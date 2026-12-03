import type {
  OutputCalculationStatus,
  PersistedWorkspaceSnapshot,
  ReviewAuditRecord,
  RouteGroup,
} from '../domain/types';
import {isOfficialValidStatus, isReusableValidCacheResult} from '../automation/jobScheduler';
import {buildPlaceQueryFingerprint} from './routeGrouping';
import type {SeedRouteCacheStore} from '../storage/seedCacheService';

export interface ReviewAuditSummary {
  totalAuditedRoutes: number;
  totalAuditedRespondents: number;
  byCategory: {
    A_LIVE_OR_CACHE: number;
    B_PROXY: number;
    C_GENERIC_SKIP_REVIEW: number;
    D_INFERRED_MODE: number;
    E_UNVERIFIED_SERVICE_OR_TRANSFER: number;
  };
  byDisposition: Partial<Record<OutputCalculationStatus, number>>;
  cacheReadyCount: number;
  needsPlacesApiCount: number;
  needsRoutesApiCount: number;
  records: ReviewAuditRecord[];
}

/**
 * Audits every non-valid, review, skipped, proxy, outlier, or unverified route group
 * in the workspace (MASTER COMMAND §11: Audit 86 Rute "Review & Dilewati").
 *
 * Classifies each audited group into Categories A..E honestly without fabricating
 * coordinates, transit stops, or distances.
 */
export function buildReviewAuditReport(
  snapshot: PersistedWorkspaceSnapshot,
  seedCache?: SeedRouteCacheStore | null
): ReviewAuditSummary {
  const records: ReviewAuditRecord[] = [];
  const rowNumberById = new Map<string, number[]>();
  for (const row of snapshot.rows) {
    const arr = rowNumberById.get(row.routeGroupId) || [];
    arr.push(row.sourceRowNumber);
    rowNumberById.set(row.routeGroupId, arr);
  }

  const byCategory = {
    A_LIVE_OR_CACHE: 0,
    B_PROXY: 0,
    C_GENERIC_SKIP_REVIEW: 0,
    D_INFERRED_MODE: 0,
    E_UNVERIFIED_SERVICE_OR_TRANSFER: 0,
  };
  const byDisposition: Partial<Record<OutputCalculationStatus, number>> = {};

  let cacheReadyCount = 0;
  let needsPlacesApiCount = 0;
  let needsRoutesApiCount = 0;
  let totalAuditedRespondents = 0;

  for (const group of snapshot.routeGroups) {
    const result = snapshot.results[group.routeFingerprint] || null;
    const isNeedsAudit =
      !group.isEligibleForApi ||
      group.geoResolution.isProxy ||
      group.geoResolution.isHomonymAmbiguous ||
      group.modePlan.decisionCategory !== 'EXPLICIT' ||
      (result !== null &&
        (!isOfficialValidStatus(result.status) || result.status === 'BERHASIL_DENGAN_PROKSI'));

    if (!isNeedsAudit) continue;

    const record = classifyRouteGroupAudit(group, snapshot, rowNumberById.get(group.routeGroupId) || [], seedCache);
    records.push(record);
    totalAuditedRespondents += group.respondentCount;

    byCategory[record.decisionCategoryCode] += 1;
    byDisposition[record.finalDisposition] = (byDisposition[record.finalDisposition] || 0) + 1;
    if (record.cacheCheckResult.startsWith('HIT_')) cacheReadyCount += 1;
    if (record.needsPlacesApi) needsPlacesApiCount += 1;
    if (record.needsRoutesApi) needsRoutesApiCount += 1;
  }

  return {
    totalAuditedRoutes: records.length,
    totalAuditedRespondents,
    byCategory,
    byDisposition,
    cacheReadyCount,
    needsPlacesApiCount,
    needsRoutesApiCount,
    records,
  };
}

function classifyRouteGroupAudit(
  group: RouteGroup,
  snapshot: PersistedWorkspaceSnapshot,
  sourceRows: number[],
  seedCache?: SeedRouteCacheStore | null
): ReviewAuditRecord {
  const result = snapshot.results[group.routeFingerprint] || null;
  const geo = group.geoResolution;
  const mode = group.modePlan;

  const seedMatch = seedCache?.lookupRouteForGroup({
    group,
    destination: snapshot.settings.destination,
  });
  const hasIdbCache = isReusableValidCacheResult(result ?? undefined);
  const placeFp = buildPlaceQueryFingerprint(geo.normalizedQuery);
  const cachedPlace = snapshot.placeResolutions[placeFp];
  const hasPlaceCache =
    (Boolean(cachedPlace) && cachedPlace.source !== 'DRY_RUN_MOCK') ||
    Boolean(seedMatch?.place || seedCache?.lookupPlaceForGroup(group).place);

  let cacheCheckResult = 'MISS (Belum ada di Seed Cache / IndexedDB)';
  if (seedMatch?.hit && seedMatch.routeResult && isOfficialValidStatus(seedMatch.routeResult.status)) {
    cacheCheckResult = `HIT_SEED (${(seedMatch.routeResult.totalDistanceMeters! / 1000).toFixed(2)} km, 0 API call)`;
  } else if (hasIdbCache) {
    cacheCheckResult = `HIT_IDB (${(result!.totalDistanceMeters! / 1000).toFixed(2)} km, 0 API call)`;
  } else if (hasPlaceCache) {
    cacheCheckResult = 'HIT_PLACE_ONLY (Place ID tersedia di cache; butuh Routes API)';
  }

  const normalizedModeText =
    mode.segments.length > 0
      ? mode.segments.map((s) => s.canonicalLabel).join(' -> ')
      : mode.modeRaw || '(Kosong)';

  const previousStatusReason =
    group.ineligibleReason ||
    result?.humanReason ||
    geo.blockReason ||
    geo.reviewReason ||
    mode.reviewReason ||
    geo.proxyMethodNote ||
    'Perlu verifikasi lanjutan';

  let decisionCategoryCode: ReviewAuditRecord['decisionCategoryCode'] = 'C_GENERIC_SKIP_REVIEW';
  let finalDisposition: OutputCalculationStatus = 'PERLU_REVIEW';
  let needsPlacesApi = false;
  let needsRoutesApi = false;
  let decisionReason = previousStatusReason;
  let followUpAction = 'Tinjau lokasi asal atau moda pada data responden.';

  if (geo.isBlockedPlaceholder) {
    decisionCategoryCode = 'C_GENERIC_SKIP_REVIEW';
    finalDisposition = 'DILEWATI';
    decisionReason =
      geo.blockReason ||
      'Lokasi asal kosong atau placeholder generik (seperti "Rumah", "-", "Kec"); dilewati agar tidak membuang API call.';
    followUpAction = 'Biarkan DILEWATI (0 API call) kecuali peneliti memiliki alamat/kecamatan asli dari kuesioner.';
  } else if (geo.isHomonymAmbiguous || geo.precisionClass === 'UNRESOLVED') {
    decisionCategoryCode = 'C_GENERIC_SKIP_REVIEW';
    finalDisposition = 'PERLU_REVIEW';
    decisionReason =
      geo.homonymWarning ||
      geo.reviewReason ||
      'Wilayah administratif tidak dapat ditentukan tanpa ambigu (homonim atau belum terstruktur).';
    followUpAction = 'Konfirmasi kelurahan/kecamatan/kota/kabupaten pada data survei asli lalu hitung ulang.';
  } else if (mode.decisionCategory === 'AMBIGUOUS' || mode.decisionCategory === 'UNRESOLVED') {
    decisionCategoryCode = 'C_GENERIC_SKIP_REVIEW';
    finalDisposition = 'PERLU_REVIEW';
    decisionReason =
      mode.reviewReason ||
      'Moda perjalanan ambigu (misal "Kendaraan Pribadi" generik, separator "/", atau kosong).';
    followUpAction = 'Klarifikasi moda spesifik responden (mobil vs motor / urutan segmen) sebelum memanggil Routes API.';
  } else if (
    result &&
    (result.status === 'SERVICE_UNVERIFIED' ||
      result.status === 'TRANSFER_BELUM_TERVERIFIKASI' ||
      result.status === 'OUTLIER_JARAK' ||
      result.status === 'PARTIAL_RESULT' ||
      result.status === 'INCOMPLETE' ||
      result.status === 'MODE_TIDAK_TERSEDIA')
  ) {
    decisionCategoryCode = 'E_UNVERIFIED_SERVICE_OR_TRANSFER';
    finalDisposition = result.status;
    decisionReason = result.humanReason;
    followUpAction =
      result.status === 'TRANSFER_BELUM_TERVERIFIKASI'
        ? 'Tetapkan simpul transfer resmi (halte/stasiun) yang menghubungkan antar-moda, atau verifikasi segmen secara manual.'
        : result.status === 'OUTLIER_JARAK'
          ? 'Periksa integritas Place ID, koordinat titik asal, atau konsistensi penjumlahan segmen pada Google Maps.'
          : result.status === 'PARTIAL_RESULT'
            ? 'Segmen yang sudah selesai tersimpan aman; lanjutkan ulang untuk melengkapi segmen berikutnya.'
            : 'Verifikasi bukti layanan operator/koridor atau cek ketersediaan rute di Google Maps Routes API.';
  } else if (mode.decisionCategory === 'INFERRED') {
    decisionCategoryCode = 'D_INFERRED_MODE';
    if (seedMatch?.hit && seedMatch.routeResult && isOfficialValidStatus(seedMatch.routeResult.status)) {
      finalDisposition = geo.isProxy ? 'BERHASIL_DENGAN_PROKSI' : 'BERHASIL_DARI_CACHE';
    } else if (hasIdbCache) {
      finalDisposition = result!.status;
    } else {
      finalDisposition = geo.isProxy ? 'BERHASIL_DENGAN_PROKSI' : 'BELUM_DIPROSES';
      needsPlacesApi = !hasPlaceCache;
      needsRoutesApi = true;
    }
    decisionReason = `Moda generik (${mode.modeRaw}) diinferensi menjadi ${normalizedModeText} dengan transparansi INFERRED.`;
    followUpAction = needsRoutesApi
      ? 'Siap dihitung melalui Google Maps Live API (atau gunakan cache) dengan label keputusan INFERRED.'
      : 'Sudah terselesaikan dari cache valid dengan label INFERRED.';
  } else if (geo.isProxy) {
    decisionCategoryCode = 'B_PROXY';
    if (seedMatch?.hit && seedMatch.routeResult && isOfficialValidStatus(seedMatch.routeResult.status)) {
      finalDisposition = 'BERHASIL_DENGAN_PROKSI';
    } else if (hasIdbCache) {
      finalDisposition = 'BERHASIL_DENGAN_PROKSI';
    } else {
      finalDisposition = result?.status || 'BELUM_DIPROSES';
      needsPlacesApi = !hasPlaceCache;
      needsRoutesApi = true;
    }
    decisionReason =
      geo.proxyMethodNote ||
      `Titik asal hanya setingkat ${geo.precisionClass}; dihitung dengan proksi administratif yang ditandai eksplisit.`;
    followUpAction = needsRoutesApi
      ? 'Jalankan Google Maps Live API menggunakan proksi administratif yang konsisten dan pertahankan label BERHASIL_DENGAN_PROKSI.'
      : 'Valid dengan label BERHASIL_DENGAN_PROKSI dari cache terverifikasi.';
  } else {
    decisionCategoryCode = 'A_LIVE_OR_CACHE';
    if (seedMatch?.hit && seedMatch.routeResult && isOfficialValidStatus(seedMatch.routeResult.status)) {
      finalDisposition = 'BERHASIL_DARI_CACHE';
    } else if (hasIdbCache) {
      finalDisposition = result!.status;
    } else {
      finalDisposition = result?.status || 'BELUM_DIPROSES';
      needsPlacesApi = !hasPlaceCache;
      needsRoutesApi = true;
    }
    decisionReason = 'Titik asal spesifik dan moda eksplisit — layak hitung Google Maps Live atau Cache-First.';
    followUpAction = needsRoutesApi
      ? 'Siap diproses via Google Maps Live API (slot aktif).'
      : 'Terselesaikan dari cache valid Google Maps (0 API call).';
  }

  return {
    routeGroupId: group.routeGroupId,
    respondentIds: group.respondentIds.slice(0, 12).join(', ') + (group.respondentIds.length > 12 ? ` (+${group.respondentIds.length - 12})` : ''),
    sourceRows: sourceRows.slice(0, 12).join(', ') + (sourceRows.length > 12 ? ` (+${sourceRows.length - 12})` : ''),
    respondentCount: group.respondentCount,
    originRaw: group.originRawSample || geo.originRawCombined,
    originResolved: result?.resolvedOrigin?.formattedAddress || geo.normalizedQuery,
    precisionTier: geo.precisionClass,
    modeRaw: mode.modeRaw,
    modeNormalized: normalizedModeText,
    decisionType: mode.decisionCategory,
    previousStatusReason,
    cacheCheckResult,
    needsPlacesApi,
    needsRoutesApi,
    finalDisposition,
    decisionCategoryCode,
    decisionReason,
    followUpAction,
  };
}
