import * as XLSX from 'xlsx';
import type {
  NormalizedRespondentRow,
  OutputCalculationStatus,
  PersistedWorkspaceSnapshot,
  RespondentQueueStatus,
  RouteGroup,
  RouteGroupResult,
  RouteJobRecord,
} from '../domain/types';
import {
  classifyRespondentQueueStatus,
  isOfficialValidStatus,
} from '../automation/jobScheduler';
import {isPiiColumnName} from '../importers/masterImporter';
import {
  formatGranularRoleLabel,
  formatMainModeCategoryLabel,
  formatSegmentRoleLabel,
  getServiceCategoryForMode,
  hydrateModePlanIfLegacy,
} from '../intelligence/modeParser';
import {scrubSensitiveText} from '../provider/googleMapsGateway';
import {metersToKm2Decimals} from '../routing/distanceValidation';
import {buildReviewAuditReport} from '../routing/reviewAuditEngine';
import type {SeedRouteCacheStore} from '../storage/seedCacheService';

/**
 * Auditable output columns appended to MASTER_HASIL:
 * preserves the 17 core columns plus the 10 explicit Access/Main/Transfer/Egress classification fields.
 */
export const MASTER_OUTPUT_COLUMNS = [
  'ID_Rute_Grup',
  'Status_Perhitungan',
  'Jarak_Total_km',
  'Jarak_Total_m',
  'Jarak_Transit_km',
  'Jarak_Jalan_Kaki_km',
  'Durasi_Menit_Info_Saja',
  'Presisi_Titik_Asal',
  'Status_Proksi_Asal',
  'Titik_Asal_Terpakai',
  'Moda_Terpakai',
  'Kategori_Keputusan_Moda',
  'Confidence_Moda',
  'Jumlah_Segmen',
  'Sumber_Hasil',
  'Alasan_Keputusan',
  'Catatan_Validasi',
  'Moda_Mentah_Responden',
  'Rangkaian_Moda_Normalisasi',
  'Moda_Pengumpan_Access',
  'Moda_Utama_Hasil',
  'Moda_Transfer',
  'Moda_Egress',
  'Kategori_Moda_Utama',
  'Kelompok_Moda_Utama',
  'Pola_Perjalanan',
  'Confidence_Klasifikasi_Moda',
  'Alasan_Klasifikasi_Moda',
  'Stasiun_Halte_Keberangkatan',
  'Stasiun_Halte_Kedatangan',
  'Status_Antrean',
  'Observed_Mode_Distance_km',
  'Inferred_Access_Distance_km',
  'Estimated_Full_Route_Distance_km',
  'Label_Estimasi_Rute',
  'Jumlah_Transfer_Jaringan',
  'Alasan_Pemilihan_Stasiun_Tujuan',
] as const;

export interface MappedRespondentOutput {
  row: NormalizedRespondentRow;
  group: RouteGroup | null;
  result: RouteGroupResult | null;
  status: OutputCalculationStatus;
  queueStatus: RespondentQueueStatus;
  outputFields: Record<(typeof MASTER_OUTPUT_COLUMNS)[number], string | number>;
}

function roundKm2(meters: number | null | undefined): number | '' {
  const km = metersToKm2Decimals(meters);
  return km === null ? '' : km;
}

function roundMinutes(seconds: number | null | undefined): number | '' {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '';
  return Math.round((seconds / 60) * 10) / 10;
}

function deriveTransitDepartureArrivalHubs(
  result: RouteGroupResult | null,
  modePlan: ReturnType<typeof hydrateModePlanIfLegacy>
): {departureHub: string; arrivalHub: string} {
  if (!result || result.segments.length === 0) {
    return {departureHub: '', arrivalHub: ''};
  }
  const transitSegs = result.segments.filter((seg) => {
    const planSeg = modePlan.segments.find((ps) => ps.segmentIndex === seg.segmentIndex);
    const granular = seg.granularRole || planSeg?.granularRole;
    if (
      granular === 'PUBLIC_TRANSPORT_FEEDER' ||
      granular === 'PUBLIC_TRANSPORT_TRUNK' ||
      granular === 'PUBLIC_TRANSPORT_TRANSFER'
    ) {
      return true;
    }
    const cat = seg.serviceCategory || planSeg?.serviceCategory || getServiceCategoryForMode(seg.canonicalModeId);
    return (
      cat === 'RAIL_MASS_TRANSIT' ||
      cat === 'BRT_BUS_TRANSIT' ||
      cat === 'PUBLIC_FEEDER_PARATRANSIT'
    );
  });
  if (transitSegs.length === 0) {
    return {departureHub: '', arrivalHub: ''};
  }
  const firstTransit = transitSegs[0];
  const lastTransit = transitSegs[transitSegs.length - 1];
  return {
    departureHub: firstTransit.originLabel || '',
    arrivalHub: lastTransit.destinationLabel || lastTransit.transferHubName || '',
  };
}

export function resolveRowExportOutput(params: {
  row: NormalizedRespondentRow;
  group: RouteGroup | null;
  result: RouteGroupResult | null;
  job?: RouteJobRecord | null;
}): MappedRespondentOutput {
  const {row, group, result} = params;

  let status: OutputCalculationStatus = 'BELUM_DIPROSES';
  if (result) {
    status = result.status;
  } else if (row.geoResolution.isBlockedPlaceholder) {
    status = 'DILEWATI';
  } else if (group && !group.isEligibleForApi) {
    status = 'PERLU_REVIEW';
  }

  // CRITICAL (MASTER COMMAND §8, §14, §15):
  // NEVER populate official distance cells for SIMULASI_BUKAN_HASIL_VALID, DRY_RUN_MOCK,
  // OUTLIER_JARAK, PERLU_REVIEW, DILEWATI, SERVICE_UNVERIFIED, TRANSFER_BELUM_TERVERIFIKASI,
  // PARTIAL_RESULT, INCOMPLETE, MODE_TIDAK_TERSEDIA, GAGAL_API, or BELUM_DIPROSES!
  const hasValidNetworkDistance =
    isOfficialValidStatus(status) &&
    result !== null &&
    result.source !== 'DRY_RUN_MOCK' &&
    result.totalDistanceMeters !== null &&
    Number.isFinite(result.totalDistanceMeters) &&
    result.totalDistanceMeters > 0;

  const totalM = hasValidNetworkDistance ? Math.round(result!.totalDistanceMeters!) : '';
  const totalKm = hasValidNetworkDistance ? roundKm2(result!.totalDistanceMeters) : '';
  const transitKm = hasValidNetworkDistance ? roundKm2(result!.transitDistanceMeters) : '';
  const walkKm = hasValidNetworkDistance ? roundKm2(result!.walkingDistanceMeters) : '';
  const durMin = hasValidNetworkDistance ? roundMinutes(result!.durationSecondsInfoOnly) : '';

  const derivedObservedMeters = hasValidNetworkDistance
    ? result!.observedModeDistanceMeters ??
      result!.segments
        .filter(
          (s) =>
            s.status === 'COMPLETED' &&
            (s.distanceMeters ?? 0) > 0 &&
            !s.isInferredAccess &&
            s.modeEvidence !== 'INFERRED_LAST_MILE'
        )
        .reduce((acc, s) => acc + Math.round(s.distanceMeters || 0), 0)
    : null;
  const derivedInferredMeters = hasValidNetworkDistance
    ? result!.inferredAccessDistanceMeters ??
      result!.segments
        .filter(
          (s) =>
            s.status === 'COMPLETED' &&
            (s.distanceMeters ?? 0) > 0 &&
            (Boolean(s.isInferredAccess) || s.modeEvidence === 'INFERRED_LAST_MILE')
        )
        .reduce((acc, s) => acc + Math.round(s.distanceMeters || 0), 0)
    : null;
  const observedKm: number | '' = hasValidNetworkDistance
    ? derivedObservedMeters && derivedObservedMeters > 0
      ? roundKm2(derivedObservedMeters)
      : totalKm
    : '';
  const inferredKm: number | '' = hasValidNetworkDistance
    ? derivedInferredMeters && derivedInferredMeters > 0
      ? roundKm2(derivedInferredMeters)
      : 0
    : '';
  const estimatedFullKm: number | '' = hasValidNetworkDistance ? totalKm : '';
  const estimationLabels =
    result?.routeEstimationLabels?.join(', ') ||
    [
      ...(row.geoResolution.isProxy ? ['PROXY_ESTIMATE'] : []),
      ...(derivedInferredMeters && derivedInferredMeters > 0 ? ['INFERRED_LAST_MILE'] : []),
    ].join(', ') ||
    (hasValidNetworkDistance ? 'DIRECT_NETWORK' : '');
  const transferCountVal: number | '' =
    result && result.segments.length > 0
      ? result.transferCount ?? Math.max(0, result.segments.length - 1)
      : '';

  const proxyStatusLabel = row.geoResolution.isProxy
    ? `PROKSI (${row.geoResolution.precisionClass})`
    : row.geoResolution.precisionClass === 'UNRESOLVED'
      ? 'TIDAK_TERPECAHKAN'
      : 'NON_PROKSI';

  const originUsed =
    result?.resolvedOrigin?.formattedAddress ||
    row.geoResolution.normalizedQuery ||
    '';

  const modePlan = hydrateModePlanIfLegacy(row.modePlan);
  const hydratedRow = modePlan === row.modePlan ? row : {...row, modePlan};

  const modaUsed =
    modePlan.segments.length > 0
      ? modePlan.segments.map((s) => s.canonicalLabel).join(' -> ')
      : modePlan.modeRaw || '';

  const validationNotes: string[] = [];
  if (row.geoResolution.proxyMethodNote) validationNotes.push(row.geoResolution.proxyMethodNote);
  if (row.geoResolution.homonymWarning) validationNotes.push(row.geoResolution.homonymWarning);
  if (row.geoResolution.blockReason) validationNotes.push(row.geoResolution.blockReason);
  if (modePlan.pipePolicyNote) validationNotes.push(modePlan.pipePolicyNote);
  if (modePlan.conflictNote) validationNotes.push(modePlan.conflictNote);
  if (modePlan.returnColumnIgnored) {
    validationNotes.push('Kolom moda pulang diabaikan sesuai aturan perjalanan berangkat (outbound).');
  }
  if (row.hasDuplicateId) {
    validationNotes.push('ID responden terdeteksi duplikat; pemetaan dikunci berdasarkan urutan baris asli.');
  }
  if (result?.distanceValidation?.straightLineMeters) {
    const slKm = (result.distanceValidation.straightLineMeters / 1000).toFixed(2);
    const ratio = result.distanceValidation.detourRatio
      ? ` (rasio ${result.distanceValidation.detourRatio.toFixed(2)}x)`
      : '';
    validationNotes.push(`Pembanding geodesik: ${slKm} km${ratio} [diagnostik saja].`);
  }
  if (
    result?.distanceValidation?.hasAnomalyWarning &&
    result.distanceValidation.anomalyWarningReason &&
    !validationNotes.includes(result.distanceValidation.anomalyWarningReason)
  ) {
    validationNotes.push(result.distanceValidation.anomalyWarningReason);
  }
  if (result?.notes?.length) {
    for (const n of result.notes) {
      if (!validationNotes.includes(n)) validationNotes.push(n);
    }
  }

  const queueStatus = classifyRespondentQueueStatus({
    row: hydratedRow,
    group,
    job: params.job || null,
    result,
  });

  const reason =
    result?.humanReason ||
    group?.ineligibleReason ||
    row.geoResolution.reviewReason ||
    modePlan.reviewReason ||
    (status === 'PARTIAL_RESULT'
      ? 'Sebagian segmen multimoda berhasil dan tersimpan, namun segmen lanjutan gagal; jarak total resmi dikosongkan.'
      : status === 'BELUM_DIPROSES'
        ? queueStatus === 'QUEUED' ||
          queueStatus === 'ROUTE_READY' ||
          queueStatus === 'MODE_CLASSIFIED' ||
          queueStatus === 'CLASSIFIED_READY'
          ? 'Terklasifikasi siap & masuk antrean perhitungan otomatis (QUEUED).'
          : 'Belum dihitung (menunggu eksekusi batch).'
        : 'Menunggu review.');

  const normalizedChainStr = (modePlan.normalized_mode_chain || []).join(' -> ');
  const {departureHub, arrivalHub} = deriveTransitDepartureArrivalHubs(result, modePlan);
  const mainModeGroupLabel =
    modePlan.mainModeGroupLabel || formatMainModeCategoryLabel(modePlan.main_mode_category);

  const outputFields: Record<(typeof MASTER_OUTPUT_COLUMNS)[number], string | number> = {
    ID_Rute_Grup: row.routeGroupId || '',
    Status_Perhitungan: status,
    Jarak_Total_km: totalKm,
    Jarak_Total_m: totalM,
    Jarak_Transit_km: transitKm,
    Jarak_Jalan_Kaki_km: walkKm,
    Durasi_Menit_Info_Saja: durMin,
    Presisi_Titik_Asal: row.geoResolution.precisionClass,
    Status_Proksi_Asal: proxyStatusLabel,
    Titik_Asal_Terpakai: originUsed,
    Moda_Terpakai: modaUsed,
    Kategori_Keputusan_Moda: modePlan.decisionCategory,
    Confidence_Moda: modePlan.confidence,
    Jumlah_Segmen:
      result && result.segments.length > 0
        ? result.segments.length
        : modePlan.segments.length,
    Sumber_Hasil: result?.source || 'NONE',
    Alasan_Keputusan: scrubSensitiveText(reason),
    Catatan_Validasi: scrubSensitiveText(validationNotes.join(' | ')),
    Moda_Mentah_Responden: scrubSensitiveText(modePlan.raw_mode_response || modePlan.modeRaw || ''),
    Rangkaian_Moda_Normalisasi: scrubSensitiveText(normalizedChainStr),
    Moda_Pengumpan_Access: scrubSensitiveText(modePlan.access_mode || ''),
    Moda_Utama_Hasil: scrubSensitiveText(modePlan.main_mode || ''),
    Moda_Transfer: scrubSensitiveText(modePlan.transfer_mode || ''),
    Moda_Egress: scrubSensitiveText(modePlan.egress_mode || ''),
    Kategori_Moda_Utama: formatMainModeCategoryLabel(modePlan.main_mode_category),
    Kelompok_Moda_Utama: mainModeGroupLabel,
    Pola_Perjalanan: modePlan.travel_pattern,
    Confidence_Klasifikasi_Moda: modePlan.mode_classification_confidence,
    Alasan_Klasifikasi_Moda: scrubSensitiveText(modePlan.classification_reason || ''),
    Stasiun_Halte_Keberangkatan: scrubSensitiveText(departureHub),
    Stasiun_Halte_Kedatangan: scrubSensitiveText(arrivalHub),
    Status_Antrean: queueStatus,
    Observed_Mode_Distance_km: observedKm,
    Inferred_Access_Distance_km: inferredKm,
    Estimated_Full_Route_Distance_km: estimatedFullKm,
    Label_Estimasi_Rute: estimationLabels,
    Jumlah_Transfer_Jaringan: transferCountVal,
    Alasan_Pemilihan_Stasiun_Tujuan: scrubSensitiveText(
      result?.destinationStationSelectionReason || ''
    ),
  };

  return {
    row: hydratedRow,
    group,
    result,
    status,
    queueStatus,
    outputFields,
  };
}

/**
 * Applies professional audit-grade formatting to a worksheet (MASTER COMMAND §14):
 * - Auto-sized column widths (`!cols`)
 * - Header autofilter (`!autofilter`)
 * - Frozen top header row (`!views`)
 * - Clean `0.00` km and `#,##0` integer meter number formatting
 * - ZERO merged cells in data tables!
 */
function styleAuditWorksheet(
  ws: XLSX.WorkSheet,
  aoa: Array<Array<string | number>>,
  kmColNames: Set<string>,
  intColNames: Set<string>
): void {
  if (aoa.length === 0 || aoa[0].length === 0) return;

  const headers = aoa[0].map((h) => String(h));
  const colWidths = headers.map((header, colIdx) => {
    let maxLen = header.length;
    const sampleLimit = Math.min(aoa.length, 250);
    for (let r = 1; r < sampleLimit; r++) {
      const val = aoa[r]?.[colIdx];
      if (val !== undefined && val !== null) {
        const len = String(val).length;
        if (len > maxLen) maxLen = len;
      }
    }
    return {wch: Math.max(12, Math.min(54, maxLen + 3))};
  });

  ws['!cols'] = colWidths;

  const range = XLSX.utils.decode_range(ws['!ref'] || 'A1');
  ws['!autofilter'] = {
    ref: XLSX.utils.encode_range({
      s: {r: 0, c: 0},
      e: {r: Math.max(0, range.e.r), c: Math.max(0, range.e.c)},
    }),
  };

  // Freeze top row cleanly (supported by Excel / LibreOffice / Google Sheets via SheetJS)
  (ws as Record<string, unknown>)['!views'] = [{state: 'frozen', ySplit: 1}];

  // Apply clean numeric formats
  for (let c = 0; c < headers.length; c++) {
    const h = headers[c];
    const isKm = kmColNames.has(h);
    const isInt = intColNames.has(h);
    if (!isKm && !isInt) continue;
    for (let r = 1; r < aoa.length; r++) {
      const addr = XLSX.utils.encode_cell({r, c});
      const cell = ws[addr];
      if (cell && cell.t === 'n') {
        cell.z = isKm ? '0.00' : '#,##0';
      }
    }
  }
}

export interface ExportWorkbookOptions {
  anonymized?: boolean;
  includeProcessLogSheet?: boolean;
  seedCache?: SeedRouteCacheStore | null;
}

export interface ExportWorkbookArtifact {
  fileName: string;
  workbook: XLSX.WorkBook;
  buffer: Uint8Array;
  summaryCounts: Record<OutputCalculationStatus, number>;
}

function createEmptySummaryCounts(): Record<OutputCalculationStatus, number> {
  return {
    BERHASIL: 0,
    BERHASIL_GOOGLE_MAPS: 0,
    BERHASIL_DARI_CACHE: 0,
    BERHASIL_DENGAN_PROKSI: 0,
    PERLU_REVIEW: 0,
    DILEWATI: 0,
    MODE_TIDAK_TERSEDIA: 0,
    SERVICE_UNVERIFIED: 0,
    TRANSFER_BELUM_TERVERIFIKASI: 0,
    OUTLIER_JARAK: 0,
    SIMULASI_BUKAN_HASIL_VALID: 0,
    PARTIAL_RESULT: 0,
    INCOMPLETE: 0,
    GAGAL_API: 0,
    GAGAL: 0,
    BELUM_DIPROSES: 0,
  };
}

/**
 * Generates Master_Hasil_Jarak_Trisakti.xlsx (or Anonim copy) with all 6 mandatory
 * research-grade sheets + README_METODOLOGI (MASTER COMMAND §14):
 * 1. MASTER_HASIL
 * 2. RINGKASAN
 * 3. DETAIL_RUTE
 * 4. DETAIL_SEGMEN
 * 5. AUDIT_REVIEW_86
 * 6. LOG_API
 * 7. README_METODOLOGI
 */
export function buildMasterResultWorkbook(
  snapshot: PersistedWorkspaceSnapshot,
  options: ExportWorkbookOptions = {}
): ExportWorkbookArtifact {
  if (!snapshot.metadata) {
    throw new Error('Belum ada dataset master yang dimuat untuk diekspor.');
  }

  const anonymized = Boolean(options.anonymized);
  const piiSet = new Set(snapshot.metadata.piiColumnsDetected);

  const originalHeaders = anonymized
    ? snapshot.metadata.originalHeaders.filter((h) => !piiSet.has(h) && !isPiiColumnName(h))
    : [...snapshot.metadata.originalHeaders];

  const groupById = new Map<string, RouteGroup>();
  for (const g of snapshot.routeGroups) {
    groupById.set(g.routeGroupId, g);
  }

  const mappedRows: MappedRespondentOutput[] = snapshot.rows.map((row) => {
    const group = groupById.get(row.routeGroupId) || null;
    const result = snapshot.results[row.routeFingerprint] || null;
    const job = snapshot.jobs[row.routeGroupId] || null;
    return resolveRowExportOutput({row, group, result, job});
  });

  const kmCols = new Set([
    'Jarak_Total_km',
    'Jarak_Transit_km',
    'Jarak_Jalan_Kaki_km',
    'Jarak_Segmen_km',
    'Jarak_Garis_Lurus_Ref_km',
    'Observed_Mode_Distance_km',
    'Inferred_Access_Distance_km',
    'Estimated_Full_Route_Distance_km',
  ]);
  const intCols = new Set([
    'Jarak_Total_m',
    'Jarak_Segmen_m',
    'Jumlah_Responden',
    'Jumlah_Segmen',
    'Kandidat_Diperiksa',
    'Durasi_ms',
  ]);

  const wb = XLSX.utils.book_new();

  // ============================================================================
  // SHEET 1: MASTER_HASIL (100% original columns + row order + 17 output columns)
  // ============================================================================
  const masterHeaders = [...originalHeaders, ...MASTER_OUTPUT_COLUMNS];
  const masterAoa: Array<Array<string | number>> = [masterHeaders];
  const summaryCounts = createEmptySummaryCounts();
  const modeDist = new Map<string, number>();

  for (const item of mappedRows) {
    summaryCounts[item.status] = (summaryCounts[item.status] || 0) + 1;
    const modeKey = String(
      item.outputFields.Moda_Utama_Hasil || item.outputFields.Moda_Terpakai || '(Kosong)'
    );
    modeDist.set(modeKey, (modeDist.get(modeKey) || 0) + 1);

    const origVals = originalHeaders.map((h) => item.row.rawCells[h] ?? '');
    const outVals = MASTER_OUTPUT_COLUMNS.map((col) => item.outputFields[col]);
    masterAoa.push([...origVals, ...outVals]);
  }

  const wsMaster = XLSX.utils.aoa_to_sheet(masterAoa);
  styleAuditWorksheet(wsMaster, masterAoa, kmCols, intCols);
  XLSX.utils.book_append_sheet(wb, wsMaster, 'MASTER_HASIL');

  // ============================================================================
  // SHEET 2: RINGKASAN
  // ============================================================================
  const uniqueGroups = snapshot.routeGroups.length;
  const dupSaved = Math.max(0, snapshot.rows.length - uniqueGroups);
  const seedHits = Object.values(snapshot.results).filter(
    (r) => r.cacheLayerHit === 'LAYER_1_SEED_JSON' && isOfficialValidStatus(r.status)
  ).length;
  const idbHits = Object.values(snapshot.jobs).filter(
    (j) => j.status === 'COMPLETED_FROM_CACHE'
  ).length;

  const ringkasanRows: Array<Array<string | number>> = [
    ['Metrik', 'Nilai', 'Keterangan'],
    ['Nama File Sumber', snapshot.metadata.fileName, 'File master yang diunggah peneliti'],
    ['Sheet Sumber Asli', snapshot.metadata.selectedSheetName, 'Urutan baris dan nilai asli dipertahankan 100% pada sheet MASTER_HASIL'],
    ['Mode Privasi Ekspor', anonymized ? 'ANONIM (Kolom PII Dihapus)' : 'MASTER LENGKAP (Kolom Asli Dipertahankan)', 'Dapat diatur melalui Pengaturan'],
    ['Tujuan Penelitian', snapshot.settings.destination.formattedAddress, `Place ID: ${snapshot.settings.destination.placeId}`],
    ['Profil Waktu Keberangkatan', snapshot.settings.departureProfile.label, snapshot.settings.departureProfile.methodologyNote],
    ['Kebijakan Routing', snapshot.settings.policy.policyVersion, 'Utama: Kepatuhan Moda Responden; Kedua: Jarak Jaringan Terpendek'],
    ['Slot API Aktif', `${snapshot.settings.activeSlotId || 'SLOT_01'} (${snapshot.settings.providerProjectScopeLabel})`, 'Rahasia API key hanya disimpan di backend server (tidak pernah diekspor)'],
    ['Total Baris Responden', snapshot.rows.length, 'Sama persis dengan jumlah baris data sumber'],
    ['Grup Rute Unik', uniqueGroups, `${dupSaved} baris duplikat dihemat melalui deduplikasi grup`],
    ['Cache Hit Layer 1 (Seed JSON)', seedHits, 'Rute valid dari database seed Google Maps (0 API call)'],
    ['Total Cache Hit (Layer 1 + Layer 2)', idbHits, 'Grup rute diselesaikan dari cache valid <=30 hari (0 API call)'],
    ['Status: BERHASIL_GOOGLE_MAPS', summaryCounts.BERHASIL_GOOGLE_MAPS + summaryCounts.BERHASIL, 'Titik asal spesifik + jarak jaringan valid langsung dari Google Maps API'],
    ['Status: BERHASIL_DARI_CACHE', summaryCounts.BERHASIL_DARI_CACHE, 'Titik asal spesifik + jarak jaringan valid dari cache Google Maps <=30 hari'],
    ['Status: BERHASIL_DENGAN_PROKSI', summaryCounts.BERHASIL_DENGAN_PROKSI, 'Jarak jaringan valid dari titik proksi administratif konsisten (ditandai eksplisit)'],
    ['Status: SIMULASI_BUKAN_HASIL_VALID', summaryCounts.SIMULASI_BUKAN_HASIL_VALID, 'Simulasi Dry-Run lokal (0 API call) — kolom jarak resmi DIKOSONGKAN'],
    ['Status: PERLU_REVIEW', summaryCounts.PERLU_REVIEW, 'Ambigu moda/homonim/wilayah belum terstruktur — kolom jarak dikosongkan'],
    ['Status: DILEWATI', summaryCounts.DILEWATI, 'Lokasi kosong/placeholder generik seperti Rumah/Kec (0 API call)'],
    ['Status: SERVICE_UNVERIFIED', summaryCounts.SERVICE_UNVERIFIED, 'Rute transit tanpa bukti operator/layanan yang sesuai moda responden'],
    ['Status: TRANSFER_BELUM_TERVERIFIKASI', summaryCounts.TRANSFER_BELUM_TERVERIFIKASI, 'Simpul transfer multimoda belum terverifikasi atau rantai tidak kontinu'],
    ['Status: OUTLIER_JARAK', summaryCounts.OUTLIER_JARAK, 'Jarak anomali dibanding garis lurus geodesik — ditahan untuk audit (tidak dipendekkan)'],
    ['Status: MODE_TIDAK_TERSEDIA', summaryCounts.MODE_TIDAK_TERSEDIA, 'Moda tidak tersedia pada jaringan provider tanpa substitusi moda'],
    ['Status: PARTIAL_RESULT', summaryCounts.PARTIAL_RESULT, 'Sebagian segmen multimoda berhasil dan tersimpan; segmen lanjutan gagal tanpa menebak total final'],
    ['Status: INCOMPLETE', summaryCounts.INCOMPLETE, 'Sebagian segmen multimoda gagal; tidak disubstitusi garis lurus'],
    ['Status: GAGAL_API', summaryCounts.GAGAL_API + summaryCounts.GAGAL, 'Gagal pada provider (error jaringan/kuota/permintaan)'],
    ['Status: BELUM_DIPROSES', summaryCounts.BELUM_DIPROSES, 'Belum dijalankan atau dijeda sebelum selesai'],
    ['Permintaan Fisik Places API', snapshot.checkpoint?.physicalPlacesRequestsUsed ?? 0, 'Hanya menghitung request nyata ke Google Places API (New)'],
    ['Permintaan Fisik Routes API', snapshot.checkpoint?.physicalRoutesRequestsUsed ?? 0, 'Hanya menghitung request nyata ke Google Routes API v2'],
    ['Total Permintaan Fisik API', snapshot.checkpoint?.physicalRequestsUsedInScope ?? 0, '0 untuk Dry-Run & Cache Hit; tagihan aktual mengacu Google Cloud'],
    ['Waktu Ekspor', new Date().toISOString(), 'Tanpa API key atau rahasia kredensial'],
    ['', '', ''],
    ['Distribusi Moda Responden (Teratas)', 'Jumlah Responden', 'Persentase'],
  ];

  const sortedModes = Array.from(modeDist.entries()).sort((a, b) => b[1] - a[1]).slice(0, 20);
  for (const [mName, count] of sortedModes) {
    const pct = snapshot.rows.length > 0 ? `${((count / snapshot.rows.length) * 100).toFixed(1)}%` : '0.0%';
    ringkasanRows.push([mName, count, pct]);
  }

  const wsSummary = XLSX.utils.aoa_to_sheet(ringkasanRows);
  styleAuditWorksheet(wsSummary, ringkasanRows, kmCols, intCols);
  XLSX.utils.book_append_sheet(wb, wsSummary, 'RINGKASAN');

  // ============================================================================
  // SHEET 3: DETAIL_RUTE (1 row per unique route group)
  // ============================================================================
  const detailRuteAoa: Array<Array<string | number>> = [
    [
      'ID_Rute_Grup',
      'Jumlah_Responden',
      'Sampel_ID_Responden',
      'Asal_Mentah',
      'Asal_Teresolusi',
      'Origin_Place_ID',
      'Origin_Lat',
      'Origin_Lng',
      'Tujuan',
      'Moda_Mentah',
      'Moda_Pengumpan_Access',
      'Moda_Utama_Hasil',
      'Moda_Transfer',
      'Moda_Egress',
      'Kategori_Moda_Utama',
      'Pola_Perjalanan',
      'Moda_Terpakai',
      'Kategori_Moda',
      'Alasan_Klasifikasi_Moda',
      'Status_Perhitungan',
      'Presisi_Asal',
      'Sumber_Hasil',
      'Layer_Cache',
      'Kandidat_Diperiksa',
      'Jarak_Total_km',
      'Jarak_Total_m',
      'Jarak_Garis_Lurus_Ref_km',
      'Rasio_Detour_Diagnostik',
      'Observed_Mode_Distance_km',
      'Inferred_Access_Distance_km',
      'Estimated_Full_Route_Distance_km',
      'Label_Estimasi_Rute',
      'Alasan_Keputusan',
    ],
  ];

  for (const group of snapshot.routeGroups) {
    const res = snapshot.results[group.routeFingerprint] || null;
    const status: OutputCalculationStatus = res
      ? res.status
      : group.geoResolution.isBlockedPlaceholder
        ? 'DILEWATI'
        : !group.isEligibleForApi
          ? 'PERLU_REVIEW'
          : 'BELUM_DIPROSES';
    const validDist =
      isOfficialValidStatus(status) && res && res.source !== 'DRY_RUN_MOCK' && res.totalDistanceMeters;
    const slKm = res?.distanceValidation?.straightLineMeters
      ? roundKm2(res.distanceValidation.straightLineMeters)
      : '';
    const detour = res?.distanceValidation?.detourRatio ?? '';

    const groupObservedMeters = validDist
      ? res!.observedModeDistanceMeters ??
        res!.segments
          .filter((s) => s.status === 'COMPLETED' && !s.isInferredAccess && s.modeEvidence !== 'INFERRED_LAST_MILE')
          .reduce((a, s) => a + Math.round(s.distanceMeters || 0), 0)
      : null;
    const groupInferredMeters = validDist
      ? res!.inferredAccessDistanceMeters ??
        res!.segments
          .filter((s) => s.status === 'COMPLETED' && (Boolean(s.isInferredAccess) || s.modeEvidence === 'INFERRED_LAST_MILE'))
          .reduce((a, s) => a + Math.round(s.distanceMeters || 0), 0)
      : null;

    const groupModePlan = hydrateModePlanIfLegacy(group.modePlan);
    detailRuteAoa.push([
      group.routeGroupId,
      group.respondentCount,
      group.respondentIds.slice(0, 8).join(', ') + (group.respondentIds.length > 8 ? ` (+${group.respondentIds.length - 8})` : ''),
      group.originRawSample || group.geoResolution.originRawCombined,
      res?.resolvedOrigin?.formattedAddress || group.geoResolution.normalizedQuery,
      res?.resolvedOrigin?.placeId || '',
      res?.resolvedOrigin?.lat ?? '',
      res?.resolvedOrigin?.lng ?? '',
      snapshot.settings.destination.displayName,
      groupModePlan.raw_mode_response || groupModePlan.modeRaw,
      groupModePlan.access_mode || '',
      groupModePlan.main_mode || '',
      groupModePlan.transfer_mode || '',
      groupModePlan.egress_mode || '',
      formatMainModeCategoryLabel(groupModePlan.main_mode_category),
      groupModePlan.travel_pattern,
      groupModePlan.segments.map((s) => s.canonicalLabel).join(' -> ') || groupModePlan.modeRaw,
      groupModePlan.decisionCategory,
      scrubSensitiveText(groupModePlan.classification_reason || ''),
      status,
      group.geoResolution.precisionClass,
      res?.source || 'NONE',
      res?.cacheLayerHit || 'NONE',
      res?.selectionAudit?.candidatesInspectedCount ?? 0,
      validDist ? roundKm2(res!.totalDistanceMeters) : '',
      validDist ? Math.round(res!.totalDistanceMeters!) : '',
      slKm,
      detour,
      validDist ? (groupObservedMeters ? roundKm2(groupObservedMeters) : roundKm2(res!.totalDistanceMeters)) : '',
      validDist ? (groupInferredMeters ? roundKm2(groupInferredMeters) : 0) : '',
      validDist ? roundKm2(res!.totalDistanceMeters) : '',
      res?.routeEstimationLabels?.join(', ') || '',
      scrubSensitiveText(res?.humanReason || group.ineligibleReason || ''),
    ]);
  }
  const wsDetailRute = XLSX.utils.aoa_to_sheet(detailRuteAoa);
  styleAuditWorksheet(wsDetailRute, detailRuteAoa, kmCols, intCols);
  XLSX.utils.book_append_sheet(wb, wsDetailRute, 'DETAIL_RUTE');

  // ============================================================================
  // SHEET 4: DETAIL_SEGMEN (always included for consistent 6-sheet structure)
  // ============================================================================
  const segAoa: Array<Array<string | number>> = [
    [
      'ID_Responden',
      'Baris_Asli',
      'ID_Rute_Grup',
      'Urutan_Segmen',
      'Moda_Mentah_Segmen',
      'Moda_Kanonis',
      'Peran_Moda',
      'Kategori_Layanan',
      'Layanan_Teramati',
      'Operator_Teramati',
      'Asal_Segmen',
      'Asal_Place_ID',
      'Tujuan_Segmen',
      'Tujuan_Place_ID',
      'Jarak_Segmen_km',
      'Jarak_Segmen_m',
      'Jarak_Transit_km',
      'Jarak_Jalan_Kaki_km',
      'Durasi_Menit_Info_Saja',
      'Faktor_Emisi_kgCO2e_per_pkm',
      'Verifikasi_Layanan',
      'Verifikasi_Transfer',
      'Simpul_Transfer',
      'Status_Segmen',
      'Mode_Bukti_Segmen',
      'Metode_Verifikasi',
      'ID_Jalur_KRL',
      'Sumber_Bukti',
      'Catatan_Segmen',
    ],
  ];

  const approvedFactors = snapshot.approvedEmissionFactors;
  for (const item of mappedRows) {
    if (!item.result || item.result.segments.length === 0) continue;
    const allowNumeric =
      isOfficialValidStatus(item.status) && item.result.source !== 'DRY_RUN_MOCK';
    for (const seg of item.result.segments) {
      const segOk = allowNumeric && seg.status === 'COMPLETED' && seg.distanceMeters !== null;
      const matchedPlanSeg = item.row.modePlan.segments.find(
        (ps) => ps.segmentIndex === seg.segmentIndex
      );
      const segRole = seg.segmentRole ?? matchedPlanSeg?.segmentRole ?? null;
      const segGranularRole = seg.granularRole ?? matchedPlanSeg?.granularRole ?? null;
      const segCategory =
        seg.serviceCategory ??
        matchedPlanSeg?.serviceCategory ??
        getServiceCategoryForMode(seg.canonicalModeId);
      const approved = approvedFactors?.[seg.canonicalModeId];
      const validFactor =
        approved &&
        approved.sourceCitation?.trim() &&
        approved.unit?.trim() &&
        typeof approved.factorKgCo2ePerPkm === 'number' &&
        Number.isFinite(approved.factorKgCo2ePerPkm)
          ? approved.factorKgCo2ePerPkm
          : '';

      segAoa.push([
        item.row.respondentId,
        item.row.sourceRowNumber,
        item.row.routeGroupId,
        seg.segmentIndex,
        seg.rawModeText,
        seg.canonicalModeId,
        segGranularRole
          ? `${formatSegmentRoleLabel(segRole)} (${formatGranularRoleLabel(segGranularRole)})`
          : formatSegmentRoleLabel(segRole),
        segCategory,
        seg.serviceNameObserved || '',
        seg.agencyNameObserved || '',
        seg.originLabel,
        seg.originPlaceId || '',
        seg.destinationLabel,
        seg.destinationPlaceId || '',
        segOk ? roundKm2(seg.distanceMeters) : '',
        segOk && seg.distanceMeters !== null ? Math.round(seg.distanceMeters) : '',
        segOk ? roundKm2(seg.transitDistanceMeters) : '',
        segOk ? roundKm2(seg.walkingAccessMeters) : '',
        segOk ? roundMinutes(seg.durationSeconds) : '',
        validFactor,
        seg.serviceVerificationStatus,
        seg.transferVerificationStatus,
        seg.transferHubName || '',
        seg.status,
        seg.modeEvidence || (seg.isInferredAccess ? 'INFERRED_LAST_MILE' : 'REPORTED'),
        seg.verificationMethod || seg.serviceVerificationTier || '',
        seg.lineId || '',
        seg.evidenceSource || '',
        scrubSensitiveText(
          seg.errorMessage ||
            seg.lastMileDetails?.inferenceReason ||
            seg.transferNote ||
            ''
        ),
      ]);
    }
  }
  const wsSeg = XLSX.utils.aoa_to_sheet(segAoa);
  styleAuditWorksheet(wsSeg, segAoa, kmCols, intCols);
  XLSX.utils.book_append_sheet(wb, wsSeg, 'DETAIL_SEGMEN');

  // ============================================================================
  // SHEET 5: AUDIT_REVIEW_86 (MASTER COMMAND §11 & §14)
  // ============================================================================
  const reviewAudit = buildReviewAuditReport(snapshot, options.seedCache);
  const auditAoa: Array<Array<string | number>> = [
    [
      'ID_Rute_Grup',
      'ID_Responden',
      'Baris_Asli',
      'Jumlah_Responden',
      'Lokasi_Asal_Mentah',
      'Lokasi_Asal_Teresolusi',
      'Presisi_Asal',
      'Moda_Mentah',
      'Moda_Normalisasi',
      'Tipe_Keputusan_Moda',
      'Alasan_Status_Sebelumnya',
      'Hasil_Cek_Cache',
      'Butuh_Places_API',
      'Butuh_Routes_API',
      'Kategori_Audit',
      'Keputusan_Akhir',
      'Alasan_Keputusan',
      'Tindak_Lanjut',
    ],
  ];
  for (const rec of reviewAudit.records) {
    auditAoa.push([
      rec.routeGroupId,
      rec.respondentIds,
      rec.sourceRows,
      rec.respondentCount,
      rec.originRaw,
      rec.originResolved,
      rec.precisionTier,
      rec.modeRaw,
      rec.modeNormalized,
      rec.decisionType,
      scrubSensitiveText(rec.previousStatusReason),
      rec.cacheCheckResult,
      rec.needsPlacesApi ? 'YA' : 'TIDAK',
      rec.needsRoutesApi ? 'YA' : 'TIDAK',
      rec.decisionCategoryCode,
      rec.finalDisposition,
      scrubSensitiveText(rec.decisionReason),
      scrubSensitiveText(rec.followUpAction),
    ]);
  }
  const wsAudit = XLSX.utils.aoa_to_sheet(auditAoa);
  styleAuditWorksheet(wsAudit, auditAoa, kmCols, intCols);
  XLSX.utils.book_append_sheet(wb, wsAudit, 'AUDIT_REVIEW_86');

  // ============================================================================
  // SHEET 6: LOG_API (Physical + Cache-First Ledger — strictly ZERO secrets!)
  // ============================================================================
  const logApiAoa: Array<Array<string | number>> = [
    [
      'Timestamp',
      'Correlation_ID',
      'ID_Rute_Grup',
      'Segmen',
      'Slot_API',
      'Alias_Slot',
      'Project_Label',
      'Layanan',
      'Operasi',
      'Cache_Outcome',
      'Terkirim_Ke_Google',
      'Jumlah_Request_Fisik',
      'HTTP_Status',
      'Kode_Error',
      'Retry',
      'Durasi_ms',
      'Catatan',
    ],
  ];
  const physicalLogs = snapshot.physicalApiLogs || [];
  if (physicalLogs.length > 0) {
    for (const lg of physicalLogs) {
      logApiAoa.push([
        lg.timestamp,
        lg.correlationId,
        lg.routeGroupId || '',
        lg.segmentId || '',
        lg.slotId || '',
        lg.slotAlias,
        lg.projectLabel,
        lg.service,
        lg.operation,
        lg.cacheOutcome,
        lg.actuallySentToGoogle ? 'YA' : 'TIDAK',
        lg.physicalRequestCount,
        lg.httpStatus ?? '',
        lg.providerErrorCode || '',
        lg.retryCount,
        lg.durationMs,
        scrubSensitiveText(lg.note),
      ]);
    }
  } else {
    for (const ev of snapshot.auditEvents) {
      logApiAoa.push([
        ev.timestamp,
        ev.id,
        ev.routeGroupId || '',
        '',
        snapshot.settings.activeSlotId || 'SLOT_01',
        snapshot.settings.providerProjectScopeLabel,
        snapshot.settings.providerProjectScopeLabel,
        'ROUTES_API_V2',
        ev.action,
        ev.source === 'DRY_RUN_MOCK' ? 'DRY_RUN_INTERNAL' : 'MISS',
        ev.source === 'GOOGLE_MAPS_LIVE' || ev.source === 'API' ? 'YA' : 'TIDAK',
        ev.source === 'GOOGLE_MAPS_LIVE' || ev.source === 'API' ? 1 : 0,
        '',
        ev.errorCategory || '',
        ev.retryCount,
        0,
        scrubSensitiveText(ev.message),
      ]);
    }
  }
  const wsLogApi = XLSX.utils.aoa_to_sheet(logApiAoa);
  styleAuditWorksheet(wsLogApi, logApiAoa, kmCols, intCols);
  XLSX.utils.book_append_sheet(wb, wsLogApi, 'LOG_API');

  // ============================================================================
  // SHEET 7: README_METODOLOGI
  // ============================================================================
  const readmeAoa: Array<Array<string | number>> = [
    ['Topik Metodologi', 'Penjelasan Resmi Penelitian'],
    ['Tujuan Penelitian', 'Mengukur jarak jaringan perjalanan berangkat (outbound) dari lokasi asal responden menuju Universitas Trisakti Kampus A berdasarkan moda yang benar-benar dipilih responden.'],
    ['Prinsip Utama', 'RESPONDENT-FIRST, DISTANCE-SECOND: Kepatuhan terhadap moda/operator/urutan segmen responden adalah syarat mutlak; jarak jaringan terpendek dipilih di antara kandidat yang patuh. Durasi bukan tujuan utama dan tidak pernah menukar moda.'],
    ['Hierarki Cache-First', 'Layer 1 (Database Seed JSON Google Maps) -> Layer 2 (IndexedDB lokal <=30 hari) -> Layer 3 (Place Cache terverifikasi) -> Layer 4 (Google Maps Live API via backend proxy).'],
    ['Kejujuran Dry-Run', 'Simulasi Dry-Run (0 API call) selalu diberi status SIMULASI_BUKAN_HASIL_VALID, tidak pernah masuk cache hasil valid, dan kolom jarak resmi pada MASTER_HASIL selalu dikosongkan.'],
    ['Validasi Geodesik & Outlier', 'Jarak garis lurus (Haversine WGS-84) hanya digunakan sebagai pembanding diagnostik. Rasio detour tinggi pada rute Google Maps yang valid diberi catatan WARNING_ANOMALY tanpa menolak atau memendekkan jarak; hanya error integritas nyata (ketidakcocokan penjumlahan segmen atau jarak <0.75x garis lurus >=2 km) yang ditandai OUTLIER_JARAK.'],
    ['Proksi Administratif', 'Jika responden hanya mencantumkan kecamatan atau kota/kabupaten tanpa alamat/kelurahan spesifik, perhitungan memakai proksi administratif konsisten dan ditandai BERHASIL_DENGAN_PROKSI.'],
    ['Multimoda Berurutan', 'Segmen multimoda dihitung berurutan (Asal -> Hub 1 -> Tujuan). Jika simpul transfer belum terverifikasi, rute dihentikan sebagai TRANSFER_BELUM_TERVERIFIKASI tanpa memutar ke kampus atau membagi jarak dengan persentase sintetik.'],
    ['Keamanan & Kepatuhan', 'API key Google Maps hanya tersimpan di variabel lingkungan server (maksimal 10 slot). Tidak ada API key pada browser, IndexedDB, log, maupun file Excel ini. Cache provider dibatasi maksimal 30 hari.'],
  ];
  const wsReadme = XLSX.utils.aoa_to_sheet(readmeAoa);
  styleAuditWorksheet(wsReadme, readmeAoa, kmCols, intCols);
  XLSX.utils.book_append_sheet(wb, wsReadme, 'README_METODOLOGI');

  const outArr = XLSX.write(wb, {bookType: 'xlsx', type: 'array'}) as ArrayBuffer;
  const buffer = new Uint8Array(outArr);
  const fileName = anonymized
    ? 'Master_Hasil_Jarak_Trisakti_Anonim.xlsx'
    : 'Master_Hasil_Jarak_Trisakti.xlsx';

  return {
    fileName,
    workbook: wb,
    buffer,
    summaryCounts,
  };
}
