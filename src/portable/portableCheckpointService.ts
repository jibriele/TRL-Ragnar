import * as XLSX from 'xlsx';
import {
  ALGORITHM_VERSION,
  APP_NAME,
  CACHE_SCHEMA_VERSION,
  DEFAULT_CACHE_TTL_DAYS,
  POLICY_VERSION,
  PORTABLE_CHECKPOINT_FILE_TYPE,
  PORTABLE_CHECKPOINT_FORMAT_VERSION,
  PROVIDER_SCHEMA_VERSION,
  TRANSIT_REGISTRY_VERSION,
  type CanonicalModeId,
  type ConflictResolutionChoice,
  type LogicalColumnRole,
  type NormalizedRespondentRow,
  type OutputCalculationStatus,
  type PersistedWorkspaceSnapshot,
  type PortableCalculationStatus,
  type PortableImportConflict,
  type PortableRespondentOverride,
  type ProviderExportLicensePolicy,
  type RouteGroup,
  type RouteGroupResult,
  type RouteJobRecord,
  type RouteSegmentResult,
  type WorkbookImportMetadata,
} from '../domain/types';
import {
  computeRespondentCheckpointCursor,
  computeRespondentQueueCounts,
  initializeJobsForGroups,
  isCacheEntryFresh,
  isOfficialValidStatus,
  isResumableJobStatus,
} from '../automation/jobScheduler';
import {isPiiColumnName} from '../importers/masterImporter';
import {resolveGeographicOrigin} from '../intelligence/geographicIntelligence';
import {
  hydrateModePlanIfLegacy,
  parseRespondentModePlan,
} from '../intelligence/modeParser';
import {computeCacheExpiryIso, scrubSensitiveText} from '../provider/googleMapsGateway';
import {metersToKm2Decimals} from '../routing/distanceValidation';
import {buildDepartureProfileKey} from '../routing/routePolicy';
import {buildRouteGroupsFromRows} from '../routing/routeGrouping';

export const PORTABLE_REQUIRED_SHEETS = [
  'PETUNJUK',
  'MASTER_RESPONDEN',
  'STATUS_PERHITUNGAN',
  'DETAIL_SEGMEN',
  'ANTRIAN_LANJUTAN',
  'PERLU_REVIEW',
] as const;

const RAW_KEY_PATTERN = /\bAIza[0-9A-Za-z_-]{20,}\b/;

// ============================================================================
// 1. DETERMINISTIC HASHING & INTEGRITY HELPERS
// ============================================================================

function fnv1aHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + (i & 0xff);
    h2 = Math.imul(h2, 0x01000193);
  }
  return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

export function computeSourceRowHash(rawCells: Record<string, string>): string {
  const keys = Object.keys(rawCells).sort();
  const payload = keys.map((k) => `${k}=${String(rawCells[k] ?? '').trim()}`).join('|');
  return `srh_${fnv1aHex(payload)}`;
}

export function computeRoutingInputHash(params: {
  originRaw: string;
  subdistrictRaw: string;
  cityRegencyRaw: string;
  modePrimaryRaw: string;
  modeOutbound1Raw: string;
  modeOutboundTransitRaw: string;
  modeOutboundExtraColumns: string[];
  destinationPlaceId: string;
}): string {
  const payload = [
    params.originRaw.trim().toLowerCase(),
    params.subdistrictRaw.trim().toLowerCase(),
    params.cityRegencyRaw.trim().toLowerCase(),
    params.modePrimaryRaw.trim().toLowerCase(),
    params.modeOutbound1Raw.trim().toLowerCase(),
    params.modeOutboundTransitRaw.trim().toLowerCase(),
    params.modeOutboundExtraColumns.map((s) => s.trim().toLowerCase()).join(';'),
    params.destinationPlaceId.trim(),
  ].join('||');
  return `rih_${fnv1aHex(payload)}`;
}

export function computePackageChecksum(params: {
  datasetId: string;
  formatVersion: string;
  masterRows: Array<{respondent_id: string; source_row_hash: string; routing_input_hash: string}>;
  statusRows: Array<{
    respondent_id: string;
    calculation_status: string;
    result_valid: string;
    jarak_satu_arah_km: string | number;
    result_version: string | number;
  }>;
}): string {
  const canonical = [
    params.formatVersion,
    params.datasetId,
    ...params.masterRows.map((m) => `${m.respondent_id}:${m.source_row_hash}:${m.routing_input_hash}`),
    '---',
    ...params.statusRows.map(
      (s) =>
        `${s.respondent_id}:${s.calculation_status}:${s.result_valid}:${s.jarak_satu_arah_km}:${s.result_version}`
    ),
  ].join('\n');
  return `chk_${fnv1aHex(canonical)}`;
}

function getEffectiveDatasetId(snapshot: PersistedWorkspaceSnapshot): string {
  return (
    snapshot.portableState?.datasetId ||
    snapshot.metadata?.datasetFingerprint ||
    'DATASET_TRISAKTI'
  );
}

// ============================================================================
// 2. DETERMINISTIC PORTABLE STATUS RESOLUTION & SUMMARY
// ============================================================================

export interface ResolvedPortableRespondentState {
  respondentId: string;
  status: PortableCalculationStatus;
  resultValid: boolean;
  distanceOneWayKm: number | null;
  transitKm: number | null;
  walkingKm: number | null;
  resultProvider: string;
  providerLicenseStatus: string;
  exportPermitted: boolean;
  completedAt: string | null;
  expiresAt: string | null;
  validationStatus: string;
  reviewReason: string;
  retryable: boolean;
  resultVersion: number;
  sourceRowHash: string;
  routingInputHash: string;
  masterRecordVersion: number;
  isAutoQueueEligible: boolean;
  queueReason: string;
  followUpAction: string;
  segments: RouteSegmentResult[];
}

export interface PortableStatusSummary {
  datasetId: string;
  totalRespondents: number;
  completedValid: number;
  notCalculated: number;
  failedRetryable: number;
  interruptedResumable: number;
  needsReview: number;
  failedFinal: number;
  simulationOnly: number;
  needsRecalculation: number;
  serviceOrTransferUnverified: number;
  notExportable: number;
  autoQueueRespondents: number;
  autoQueueUniqueGroups: number;
  progressPct: number;
}

export function isPortableStatusAutoResumable(status: PortableCalculationStatus): boolean {
  return (
    status === 'NOT_CALCULATED' ||
    status === 'FAILED_RETRYABLE' ||
    status === 'INTERRUPTED_RESUMABLE' ||
    status === 'SIMULATION_ONLY' ||
    status === 'SOURCE_DATA_CHANGED' ||
    status === 'NEEDS_RECALCULATION'
  );
}

export function resolvePortableRespondentState(params: {
  row: NormalizedRespondentRow;
  group: RouteGroup | null;
  job: RouteJobRecord | null;
  result: RouteGroupResult | null;
  destinationPlaceId: string;
  override?: PortableRespondentOverride;
  exportLicensePolicy: ProviderExportLicensePolicy;
  nowMs?: number;
}): ResolvedPortableRespondentState {
  const {row, group, job, result, destinationPlaceId, override, exportLicensePolicy} = params;
  const nowMs = params.nowMs ?? Date.now();

  const sourceRowHash = computeSourceRowHash(row.rawCells);
  const routingInputHash = computeRoutingInputHash({
    originRaw: row.originRaw,
    subdistrictRaw: row.subdistrictRaw,
    cityRegencyRaw: row.cityRegencyRaw,
    modePrimaryRaw: row.modePrimaryRaw,
    modeOutbound1Raw: row.modeOutbound1Raw,
    modeOutboundTransitRaw: row.modeOutboundTransitRaw,
    modeOutboundExtraColumns: row.modeOutboundExtraColumns,
    destinationPlaceId,
  });

  const masterRecordVersion = override?.masterRecordVersion || 1;
  const resultVersion = override?.resultVersion || 1;
  const inputIsClearForAutoQueue = Boolean(group?.isEligibleForApi);

  // 1. Explicit respondent-level forced override (e.g. SOURCE_DATA_CHANGED / NEEDS_RECALCULATION)
  if (
    override?.forcedStatus === 'NEEDS_RECALCULATION' ||
    override?.forcedStatus === 'SOURCE_DATA_CHANGED'
  ) {
    return {
      respondentId: row.respondentId,
      status: override.forcedStatus,
      resultValid: false,
      distanceOneWayKm: null,
      transitKm: null,
      walkingKm: null,
      resultProvider: 'NONE',
      providerLicenseStatus: 'PENDING_RECALCULATION',
      exportPermitted: true,
      completedAt: null,
      expiresAt: null,
      validationStatus: 'ROUTING_INPUT_CHANGED',
      reviewReason: override.reviewReason || 'Field asal atau moda berubah; perlu hitung ulang.',
      retryable: true,
      resultVersion,
      sourceRowHash,
      routingInputHash,
      masterRecordVersion,
      isAutoQueueEligible: inputIsClearForAutoQueue,
      queueReason: inputIsClearForAutoQueue
        ? 'Input rute berubah (SOURCE_DATA_CHANGED / NEEDS_RECALCULATION).'
        : 'Input berubah namun masih memerlukan review manual sebelum dihitung.',
      followUpAction: inputIsClearForAutoQueue
        ? 'Hitung ulang otomatis hanya untuk respondent_id ini.'
        : 'Perbaiki alamat/moda responden sebelum dihitung ulang.',
      segments: [],
    };
  }

  // 2. Valid completed result check
  const hasRealValidResult =
    result !== null &&
    result.source !== 'DRY_RUN_MOCK' &&
    result.status !== 'SIMULASI_BUKAN_HASIL_VALID' &&
    isOfficialValidStatus(result.status) &&
    result.totalDistanceMeters !== null &&
    Number.isFinite(result.totalDistanceMeters) &&
    result.totalDistanceMeters > 0;

  if (hasRealValidResult && result) {
    const isGoogleProvider =
      result.source === 'GOOGLE_MAPS_LIVE' ||
      result.source === 'CACHE_GOOGLE_MAPS' ||
      result.source === 'API' ||
      result.source === 'CACHE_VALID';
    const freshWithin30Days = isCacheEntryFresh(result.expiresAt, nowMs);

    // Section I: Provider license & exportability honesty check
    let exportPermitted = true;
    let providerLicenseStatus = 'OPEN_LICENSE_EXPORTABLE';
    if (isGoogleProvider) {
      if (exportLicensePolicy === 'STRICT_NO_PROVIDER_DISTANCE_EXPORT') {
        exportPermitted = false;
        providerLicenseStatus = 'GOOGLE_MAPS_RESTRICTED_NO_EXPORT';
      } else if (!freshWithin30Days) {
        exportPermitted = false;
        providerLicenseStatus = 'GOOGLE_MAPS_CACHE_EXPIRED_GT_30D';
      } else if (exportLicensePolicy === 'TEMPORARY_CHECKPOINT_30D') {
        exportPermitted = true;
        providerLicenseStatus = 'GOOGLE_MAPS_TEMP_CHECKPOINT_30D';
      } else {
        exportPermitted = true;
        providerLicenseStatus = 'RESEARCH_LICENSE_AUTHORIZED';
      }
    }

    if (!exportPermitted) {
      return {
        respondentId: row.respondentId,
        status: 'PROVIDER_RESULT_NOT_EXPORTABLE',
        resultValid: false,
        distanceOneWayKm: null,
        transitKm: null,
        walkingKm: null,
        resultProvider: isGoogleProvider ? 'GOOGLE_MAPS_PLATFORM' : result.source,
        providerLicenseStatus,
        exportPermitted: false,
        completedAt: result.calculatedAt || null,
        expiresAt: result.expiresAt || null,
        validationStatus: 'EXPORT_BLOCKED_BY_PROVIDER_LICENSE',
        reviewReason:
          providerLicenseStatus === 'GOOGLE_MAPS_CACHE_EXPIRED_GT_30D'
            ? 'Hasil melewati batas 30 hari cache Google Maps; jarak tidak diekspor.'
            : 'Kebijakan lisensi ketat aktif: jarak Google Maps tidak diekspor ke file transfer.',
        retryable: false,
        resultVersion,
        sourceRowHash,
        routingInputHash,
        masterRecordVersion,
        isAutoQueueEligible: false,
        queueReason: '',
        followUpAction:
          'Gunakan provider berlisensi ekspor terbuka atau perjanjian lisensi riset, atau hitung ulang di lingkungan tujuan.',
        segments: [],
      };
    }

    const km = metersToKm2Decimals(result.totalDistanceMeters);
    return {
      respondentId: row.respondentId,
      status: 'COMPLETED_VALID',
      resultValid: true,
      distanceOneWayKm: km,
      transitKm: metersToKm2Decimals(result.transitDistanceMeters),
      walkingKm: metersToKm2Decimals(result.walkingDistanceMeters),
      resultProvider: isGoogleProvider ? 'GOOGLE_MAPS_PLATFORM' : result.source,
      providerLicenseStatus,
      exportPermitted: true,
      completedAt: result.calculatedAt || new Date(nowMs).toISOString(),
      expiresAt: result.expiresAt || computeCacheExpiryIso(result.calculatedAt || new Date(nowMs).toISOString(), DEFAULT_CACHE_TTL_DAYS),
      validationStatus: result.status,
      reviewReason: '',
      retryable: false,
      resultVersion,
      sourceRowHash,
      routingInputHash,
      masterRecordVersion,
      isAutoQueueEligible: false,
      queueReason: '',
      followUpAction: 'Sudah valid — otomatis dilewati saat import & lanjutkan.',
      segments: result.segments || [],
    };
  }

  // 3. Dry-Run Simulation (NEVER valid!)
  if (result && (result.source === 'DRY_RUN_MOCK' || result.status === 'SIMULASI_BUKAN_HASIL_VALID')) {
    return {
      respondentId: row.respondentId,
      status: 'SIMULATION_ONLY',
      resultValid: false,
      distanceOneWayKm: null,
      transitKm: null,
      walkingKm: null,
      resultProvider: 'DRY_RUN_MOCK',
      providerLicenseStatus: 'SIMULATION_NOT_VALID',
      exportPermitted: false,
      completedAt: null,
      expiresAt: null,
      validationStatus: 'SIMULASI_BUKAN_HASIL_VALID',
      reviewReason: 'Hasil berasal dari simulasi Dry-Run (bukan jarak valid Google Maps).',
      retryable: inputIsClearForAutoQueue,
      resultVersion,
      sourceRowHash,
      routingInputHash,
      masterRecordVersion,
      isAutoQueueEligible: inputIsClearForAutoQueue,
      queueReason: inputIsClearForAutoQueue
        ? 'Hasil sebelumnya hanya simulasi Dry-Run; perlu dihitung dengan provider LIVE.'
        : 'Simulasi Dry-Run namun input belum memenuhi syarat auto-routing.',
      followUpAction: inputIsClearForAutoQueue
        ? 'Akan dihitung otomatis pada mode LIVE.'
        : 'Lengkapi data lokasi/moda sebelum hitung LIVE.',
      segments: [],
    };
  }

  // 4. Service / Transfer unverified (held for review, NEVER completed valid)
  if (result?.status === 'SERVICE_UNVERIFIED' || override?.forcedStatus === 'SERVICE_UNVERIFIED') {
    return {
      respondentId: row.respondentId,
      status: 'SERVICE_UNVERIFIED',
      resultValid: false,
      distanceOneWayKm: null,
      transitKm: null,
      walkingKm: null,
      resultProvider: result?.source || 'NONE',
      providerLicenseStatus: 'UNVERIFIED_HELD',
      exportPermitted: false,
      completedAt: null,
      expiresAt: null,
      validationStatus: 'SERVICE_UNVERIFIED',
      reviewReason: result?.humanReason || override?.reviewReason || 'Bukti operator/layanan transit belum terverifikasi.',
      retryable: false,
      resultVersion,
      sourceRowHash,
      routingInputHash,
      masterRecordVersion,
      isAutoQueueEligible: false,
      queueReason: '',
      followUpAction: 'Verifikasi layanan transit yang dimaksud responden secara manual.',
      segments: [],
    };
  }

  if (result?.status === 'TRANSFER_BELUM_TERVERIFIKASI' || override?.forcedStatus === 'TRANSFER_UNVERIFIED') {
    return {
      respondentId: row.respondentId,
      status: 'TRANSFER_UNVERIFIED',
      resultValid: false,
      distanceOneWayKm: null,
      transitKm: null,
      walkingKm: null,
      resultProvider: result?.source || 'NONE',
      providerLicenseStatus: 'UNVERIFIED_HELD',
      exportPermitted: false,
      completedAt: null,
      expiresAt: null,
      validationStatus: 'TRANSFER_BELUM_TERVERIFIKASI',
      reviewReason: result?.humanReason || override?.reviewReason || 'Titik transfer antarsegmen multimoda belum terverifikasi.',
      retryable: false,
      resultVersion,
      sourceRowHash,
      routingInputHash,
      masterRecordVersion,
      isAutoQueueEligible: false,
      queueReason: '',
      followUpAction: 'Tentukan hub/halte/stasiun transfer yang terverifikasi sebelum hitung ulang.',
      segments: [],
    };
  }

  // 4b. Partial multimodal result (completed earlier segment(s) preserved, downstream segment incomplete)
  if (
    result &&
    (result.status === 'PARTIAL_RESULT' || result.status === 'INCOMPLETE') &&
    result.segments.some((s) => s.status === 'COMPLETED' && (s.distanceMeters ?? 0) > 0)
  ) {
    return {
      respondentId: row.respondentId,
      status: 'INTERRUPTED_RESUMABLE',
      resultValid: false,
      distanceOneWayKm: null,
      transitKm: null,
      walkingKm: null,
      resultProvider: result.source || 'NONE',
      providerLicenseStatus: 'PARTIAL_SEGMENT_SAVED',
      exportPermitted: false,
      completedAt: null,
      expiresAt: null,
      validationStatus: 'PARTIAL_RESULT',
      reviewReason:
        result.humanReason ||
        'Sebagian segmen multimoda berhasil diselesaikan; segmen lanjutan belum selesai.',
      retryable: true,
      resultVersion,
      sourceRowHash,
      routingInputHash,
      masterRecordVersion,
      isAutoQueueEligible: inputIsClearForAutoQueue,
      queueReason: inputIsClearForAutoQueue
        ? 'Hasil parsial tersimpan — lanjutkan ulang untuk melengkapi segmen tersisa.'
        : 'Hasil parsial tersimpan namun memerlukan review input sebelum lanjut.',
      followUpAction: 'Lanjutkan eksekusi antrean untuk menyelesaikan segmen multimoda yang tersisa.',
      segments: result.segments,
    };
  }

  // 5. Blocked placeholder or ineligible input -> NEEDS_REVIEW
  if (!inputIsClearForAutoQueue || result?.status === 'PERLU_REVIEW' || result?.status === 'DILEWATI' || result?.status === 'OUTLIER_JARAK' || result?.status === 'MODE_TIDAK_TERSEDIA') {
    const reason =
      result?.humanReason ||
      group?.ineligibleReason ||
      row.geoResolution.blockReason ||
      row.geoResolution.reviewReason ||
      row.modePlan.reviewReason ||
      override?.reviewReason ||
      'Lokasi atau moda perlu peninjauan manual sebelum dihitung.';
    return {
      respondentId: row.respondentId,
      status: 'NEEDS_REVIEW',
      resultValid: false,
      distanceOneWayKm: null,
      transitKm: null,
      walkingKm: null,
      resultProvider: result?.source || 'NONE',
      providerLicenseStatus: 'NOT_APPLICABLE',
      exportPermitted: false,
      completedAt: null,
      expiresAt: null,
      validationStatus: result?.status || (row.geoResolution.isBlockedPlaceholder ? 'DILEWATI' : 'PERLU_REVIEW'),
      reviewReason: reason,
      retryable: false,
      resultVersion,
      sourceRowHash,
      routingInputHash,
      masterRecordVersion,
      isAutoQueueEligible: false,
      queueReason: '',
      followUpAction: 'Perbaiki alamat asal atau klarifikasi moda di master sebelum dihitung.',
      segments: [],
    };
  }

  // 6. Job-level statuses: FAILED_RETRYABLE, FAILED_FINAL, IN_PROGRESS / INTERRUPTED_RESUMABLE
  if (job?.status === 'FAILED_RETRYABLE' || override?.forcedStatus === 'FAILED_RETRYABLE') {
    const errReason =
      job?.lastErrorMessage ||
      override?.reviewReason ||
      'Kegagalan sementara (kuota/rate limit/jaringan); aman dicoba ulang.';
    return {
      respondentId: row.respondentId,
      status: 'FAILED_RETRYABLE',
      resultValid: false,
      distanceOneWayKm: null,
      transitKm: null,
      walkingKm: null,
      resultProvider: 'NONE',
      providerLicenseStatus: 'NOT_APPLICABLE',
      exportPermitted: false,
      completedAt: null,
      expiresAt: null,
      validationStatus: job?.lastErrorCategory || 'FAILED_RETRYABLE',
      reviewReason: errReason,
      retryable: true,
      resultVersion,
      sourceRowHash,
      routingInputHash,
      masterRecordVersion,
      isAutoQueueEligible: true,
      queueReason: `Gagal sementara (${job?.lastErrorCategory || 'RETRYABLE'}) — layak dicoba ulang.`,
      followUpAction: 'Lanjutkan perhitungan setelah kuota/slot API siap.',
      segments: [],
    };
  }

  if (job?.status === 'FAILED_FINAL' || override?.forcedStatus === 'FAILED_FINAL') {
    const errReason =
      job?.lastErrorMessage ||
      override?.reviewReason ||
      'Error final dari provider; tidak di-retry otomatis.';
    return {
      respondentId: row.respondentId,
      status: 'FAILED_FINAL',
      resultValid: false,
      distanceOneWayKm: null,
      transitKm: null,
      walkingKm: null,
      resultProvider: 'NONE',
      providerLicenseStatus: 'NOT_APPLICABLE',
      exportPermitted: false,
      completedAt: null,
      expiresAt: null,
      validationStatus: job?.lastErrorCategory || 'FAILED_FINAL',
      reviewReason: errReason,
      retryable: false,
      resultVersion,
      sourceRowHash,
      routingInputHash,
      masterRecordVersion,
      isAutoQueueEligible: false,
      queueReason: '',
      followUpAction: 'Periksa konfigurasi API / perbaiki data responden secara manual.',
      segments: [],
    };
  }

  if (
    job?.status === 'RUNNING' ||
    job?.status === 'PAUSED' ||
    job?.status === 'PLACE_RESOLVED' ||
    job?.status === 'ROUTE_REQUESTED' ||
    job?.status === 'SEGMENT_COMPLETED' ||
    override?.forcedStatus === 'INTERRUPTED_RESUMABLE'
  ) {
    return {
      respondentId: row.respondentId,
      status: 'INTERRUPTED_RESUMABLE',
      resultValid: false,
      distanceOneWayKm: null,
      transitKm: null,
      walkingKm: null,
      resultProvider: 'NONE',
      providerLicenseStatus: 'NOT_APPLICABLE',
      exportPermitted: false,
      completedAt: null,
      expiresAt: null,
      validationStatus: 'INTERRUPTED_AT_EXPORT',
      reviewReason: 'Pekerjaan sedang berlangsung/dijeda saat export; belum selesai valid.',
      retryable: true,
      resultVersion,
      sourceRowHash,
      routingInputHash,
      masterRecordVersion,
      isAutoQueueEligible: true,
      queueReason: 'Terputus saat export/jeda — dilanjutkan dari checkpoint aman.',
      followUpAction: 'Akan dilanjutkan otomatis pada akun/lingkungan tujuan.',
      segments: [],
    };
  }

  // 7. Default: NOT_CALCULATED
  return {
    respondentId: row.respondentId,
    status: 'NOT_CALCULATED',
    resultValid: false,
    distanceOneWayKm: null,
    transitKm: null,
    walkingKm: null,
    resultProvider: 'NONE',
    providerLicenseStatus: 'NOT_APPLICABLE',
    exportPermitted: false,
    completedAt: null,
    expiresAt: null,
    validationStatus: 'NOT_CALCULATED',
    reviewReason: '',
    retryable: true,
    resultVersion,
    sourceRowHash,
    routingInputHash,
    masterRecordVersion,
    isAutoQueueEligible: true,
    queueReason: 'Belum dihitung; asal, tujuan, dan moda sudah jelas.',
    followUpAction: 'Masuk antrean hitung otomatis.',
    segments: [],
  };
}

export function computePortableStatusSummary(
  snapshot: PersistedWorkspaceSnapshot,
  exportLicensePolicy?: ProviderExportLicensePolicy
): PortableStatusSummary {
  const policy =
    exportLicensePolicy || snapshot.portableState?.exportLicensePolicy || 'TEMPORARY_CHECKPOINT_30D';
  const groupById = new Map<string, RouteGroup>();
  for (const g of snapshot.routeGroups) groupById.set(g.routeGroupId, g);

  let completedValid = 0;
  let notCalculated = 0;
  let failedRetryable = 0;
  let interruptedResumable = 0;
  let needsReview = 0;
  let failedFinal = 0;
  let simulationOnly = 0;
  let needsRecalculation = 0;
  let serviceOrTransferUnverified = 0;
  let notExportable = 0;
  let autoQueueRespondents = 0;
  const queuedGroupIds = new Set<string>();

  for (const row of snapshot.rows) {
    const group = groupById.get(row.routeGroupId) || null;
    const job = snapshot.jobs[row.routeGroupId] || null;
    const result = snapshot.results[row.routeFingerprint] || null;
    const override = snapshot.portableState?.respondentMeta[row.respondentId];

    const st = resolvePortableRespondentState({
      row,
      group,
      job,
      result,
      destinationPlaceId: snapshot.settings.destination.placeId,
      override,
      exportLicensePolicy: policy,
    });

    switch (st.status) {
      case 'COMPLETED_VALID':
        completedValid++;
        break;
      case 'NOT_CALCULATED':
        notCalculated++;
        break;
      case 'FAILED_RETRYABLE':
        failedRetryable++;
        break;
      case 'INTERRUPTED_RESUMABLE':
        interruptedResumable++;
        break;
      case 'NEEDS_REVIEW':
        needsReview++;
        break;
      case 'FAILED_FINAL':
        failedFinal++;
        break;
      case 'SIMULATION_ONLY':
        simulationOnly++;
        break;
      case 'SOURCE_DATA_CHANGED':
      case 'NEEDS_RECALCULATION':
        needsRecalculation++;
        break;
      case 'SERVICE_UNVERIFIED':
      case 'TRANSFER_UNVERIFIED':
        serviceOrTransferUnverified++;
        break;
      case 'PROVIDER_RESULT_NOT_EXPORTABLE':
        notExportable++;
        break;
    }

    if (st.isAutoQueueEligible) {
      autoQueueRespondents++;
      if (row.routeGroupId) queuedGroupIds.add(row.routeGroupId);
    }
  }

  const totalRespondents = snapshot.rows.length;
  const progressPct =
    totalRespondents > 0 ? Math.round((completedValid / totalRespondents) * 100) : 0;

  return {
    datasetId: getEffectiveDatasetId(snapshot),
    totalRespondents,
    completedValid,
    notCalculated,
    failedRetryable,
    interruptedResumable,
    needsReview,
    failedFinal,
    simulationOnly,
    needsRecalculation,
    serviceOrTransferUnverified,
    notExportable,
    autoQueueRespondents,
    autoQueueUniqueGroups: queuedGroupIds.size,
    progressPct,
  };
}

// ============================================================================
// 3. EXPORT PAKET LANJUTAN (.XLSX) — 6 SHEETS (SECTION C & F & I)
// ============================================================================

export interface PortableCheckpointExportOptions {
  exportLicensePolicy?: ProviderExportLicensePolicy;
  exportedAtIso?: string;
}

export interface PortableCheckpointExportArtifact {
  fileName: string;
  datasetId: string;
  checksum: string;
  workbook: XLSX.WorkBook;
  buffer: Uint8Array;
  summary: PortableStatusSummary;
  exportLicensePolicy: ProviderExportLicensePolicy;
  licenseDisclosure: string;
}

function styleSimpleTableSheet(
  ws: XLSX.WorkSheet,
  aoa: Array<Array<string | number>>,
  kmColumns: Set<string> = new Set()
): void {
  if (aoa.length === 0 || aoa[0].length === 0) return;
  const headers = aoa[0].map((h) => String(h));
  ws['!cols'] = headers.map((h, colIdx) => {
    let maxLen = h.length;
    const limit = Math.min(aoa.length, 250);
    for (let r = 1; r < limit; r++) {
      const val = aoa[r]?.[colIdx];
      if (val !== undefined && val !== null) {
        maxLen = Math.max(maxLen, String(val).length);
      }
    }
    return {wch: Math.max(12, Math.min(54, maxLen + 3))};
  });
  const range = XLSX.utils.decode_range(ws['!ref'] || 'A1');
  ws['!autofilter'] = {
    ref: XLSX.utils.encode_range({
      s: {r: 0, c: 0},
      e: {r: Math.max(0, range.e.r), c: Math.max(0, range.e.c)},
    }),
  };
  (ws as Record<string, unknown>)['!views'] = [{state: 'frozen', ySplit: 1}];

  for (let c = 0; c < headers.length; c++) {
    if (!kmColumns.has(headers[c])) continue;
    for (let r = 1; r < aoa.length; r++) {
      const cell = ws[XLSX.utils.encode_cell({r, c})];
      if (cell && cell.t === 'n') {
        cell.z = '0.00';
      }
    }
  }
}

function formatFilenameTimestamp(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}_${pad(
    d.getUTCHours()
  )}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

function sanitizeIdForFilename(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32);
  return cleaned || 'DATASET';
}

function buildLicenseDisclosure(policy: ProviderExportLicensePolicy): string {
  switch (policy) {
    case 'OPEN_LICENSE_EXPORTABLE':
      return 'Provider/sumber routing berlisensi ekspor terbuka/riset disetujui; jarak valid dapat disimpan dan dipindahkan antar lingkungan.';
    case 'STRICT_NO_PROVIDER_DISTANCE_EXPORT':
      return 'Mode Kepatuhan Ketat aktif: jarak dari Google Maps Platform TIDAK diekspor (ditandai PROVIDER_RESULT_NOT_EXPORTABLE); hanya metadata status dan data master yang dipindahkan.';
    case 'TEMPORARY_CHECKPOINT_30D':
    default:
      return 'Checkpoint kerja sementara (batas <=30 hari untuk cache Google Maps Platform tanpa raw response/koordinat). Untuk penyimpanan permanen lintas proyek, gunakan provider berlisensi terbuka atau perjanjian lisensi Google Maps Platform yang sesuai.';
  }
}

export function exportPortableCheckpointWorkbook(
  snapshot: PersistedWorkspaceSnapshot,
  options: PortableCheckpointExportOptions = {}
): PortableCheckpointExportArtifact {
  if (!snapshot.metadata || snapshot.rows.length === 0) {
    throw new Error('Tidak ada dataset aktif untuk diekspor sebagai Paket Lanjutan.');
  }

  const exportedAtIso = options.exportedAtIso || new Date().toISOString();
  const exportLicensePolicy: ProviderExportLicensePolicy =
    options.exportLicensePolicy ||
    snapshot.portableState?.exportLicensePolicy ||
    'TEMPORARY_CHECKPOINT_30D';
  const datasetId = getEffectiveDatasetId(snapshot);
  const destinationLabel = snapshot.settings.destination.formattedAddress;
  const destinationPlaceId = snapshot.settings.destination.placeId;
  const licenseDisclosure = buildLicenseDisclosure(exportLicensePolicy);

  const groupById = new Map<string, RouteGroup>();
  for (const g of snapshot.routeGroups) groupById.set(g.routeGroupId, g);

  const originalHeaders = snapshot.metadata.originalHeaders.filter(
    (h) => !RAW_KEY_PATTERN.test(h)
  );
  // Standard reserved master columns on MASTER_RESPONDEN
  const fixedMasterHeaders = [
    'dataset_id',
    'respondent_id',
    'source_row_number',
    'alamat_asal_mentah',
    'kecamatan_mentah',
    'kota_kabupaten_mentah',
    'moda_mentah',
    'moda_pergi_detail_1',
    'moda_transit_pergi',
    'tujuan',
    'frekuensi_mingguan',
    'kategori_energi',
    'source_row_hash',
    'routing_input_hash',
    'master_record_version',
  ];
  const fixedSet = new Set(fixedMasterHeaders);
  const extraRawHeaders = originalHeaders.filter((h) => !fixedSet.has(h));
  const masterHeaders = [...fixedMasterHeaders, ...extraRawHeaders];

  const masterAoa: Array<Array<string | number>> = [masterHeaders];
  const statusHeaders = [
    'dataset_id',
    'respondent_id',
    'calculation_status',
    'route_input_signature',
    'normalized_mode',
    'access_mode',
    'main_mode',
    'transfer_mode',
    'egress_mode',
    'main_mode_category',
    'mode_classification_confidence',
    'classification_reason',
    'decision_type',
    'pola_perjalanan',
    'urutan_moda',
    'origin_quality',
    'result_valid',
    'jarak_satu_arah_km',
    'jarak_transit_km',
    'jarak_jalan_kaki_km',
    'result_provider',
    'provider_license_status',
    'calculation_completed_at',
    'cache_expires_at',
    'validation_status',
    'review_reason',
    'retryable',
    'result_version',
  ];
  const statusAoa: Array<Array<string | number>> = [statusHeaders];

  const segmentHeaders = [
    'respondent_id',
    'segment_number',
    'segment_mode',
    'segment_role',
    'segment_origin',
    'segment_destination',
    'segment_distance_km',
    'segment_validation_status',
    'segment_result_version',
  ];
  const segmentAoa: Array<Array<string | number>> = [segmentHeaders];

  const queueHeaders = [
    'respondent_id',
    'asal',
    'tujuan',
    'moda_mentah',
    'moda_normalisasi',
    'status_sebelumnya',
    'alasan_masuk_antrean',
  ];
  const queueAoa: Array<Array<string | number>> = [queueHeaders];

  const reviewHeaders = [
    'respondent_id',
    'asal',
    'tujuan',
    'moda_mentah',
    'alasan_review',
    'tindakan_yang_diperlukan',
  ];
  const reviewAoa: Array<Array<string | number>> = [reviewHeaders];

  const checksumMasterInputs: Array<{
    respondent_id: string;
    source_row_hash: string;
    routing_input_hash: string;
  }> = [];
  const checksumStatusInputs: Array<{
    respondent_id: string;
    calculation_status: string;
    result_valid: string;
    jarak_satu_arah_km: string | number;
    result_version: string | number;
  }> = [];

  const nowMs = Date.parse(exportedAtIso) || Date.now();

  for (const row of snapshot.rows) {
    const group = groupById.get(row.routeGroupId) || null;
    const job = snapshot.jobs[row.routeGroupId] || null;
    const result = snapshot.results[row.routeFingerprint] || null;
    const override = snapshot.portableState?.respondentMeta[row.respondentId];

    const resolved = resolvePortableRespondentState({
      row,
      group,
      job,
      result,
      destinationPlaceId,
      override,
      exportLicensePolicy,
      nowMs,
    });

    const masterRow: Array<string | number> = [
      datasetId,
      row.respondentId,
      row.sourceRowNumber,
      scrubSensitiveText(row.originRaw),
      scrubSensitiveText(row.subdistrictRaw),
      scrubSensitiveText(row.cityRegencyRaw),
      scrubSensitiveText(row.modePrimaryRaw),
      scrubSensitiveText(row.modeOutbound1Raw),
      scrubSensitiveText(row.modeOutboundTransitRaw),
      scrubSensitiveText(destinationLabel),
      scrubSensitiveText(row.weeklyFrequencyRaw),
      scrubSensitiveText(row.energyCategoryRaw),
      resolved.sourceRowHash,
      resolved.routingInputHash,
      resolved.masterRecordVersion,
      ...extraRawHeaders.map((h) => scrubSensitiveText(row.rawCells[h] ?? '')),
    ];
    masterAoa.push(masterRow);
    checksumMasterInputs.push({
      respondent_id: row.respondentId,
      source_row_hash: resolved.sourceRowHash,
      routing_input_hash: resolved.routingInputHash,
    });

    const modePlan = hydrateModePlanIfLegacy(row.modePlan);
    const normalizedModeStr =
      modePlan.segments.length > 0
        ? modePlan.segments.map((s) => s.canonicalLabel).join(' -> ')
        : modePlan.modeRaw || '';
    const modeSequenceCodes =
      modePlan.segments.length > 0
        ? modePlan.segments.map((s) => s.canonicalModeId).join(' -> ')
        : 'UNKNOWN';
    const tripPattern = modePlan.travel_pattern;
    const resultValidStr = resolved.resultValid ? 'TRUE' : 'FALSE';
    const distCell: string | number =
      resolved.resultValid && resolved.exportPermitted && resolved.distanceOneWayKm !== null
        ? resolved.distanceOneWayKm
        : '';
    const transitCell: string | number =
      resolved.resultValid && resolved.exportPermitted && resolved.transitKm !== null
        ? resolved.transitKm
        : '';
    const walkCell: string | number =
      resolved.resultValid && resolved.exportPermitted && resolved.walkingKm !== null
        ? resolved.walkingKm
        : '';

    statusAoa.push([
      datasetId,
      row.respondentId,
      resolved.status,
      resolved.routingInputHash,
      scrubSensitiveText(normalizedModeStr),
      scrubSensitiveText(modePlan.access_mode || ''),
      scrubSensitiveText(modePlan.main_mode || ''),
      scrubSensitiveText(modePlan.transfer_mode || ''),
      scrubSensitiveText(modePlan.egress_mode || ''),
      modePlan.main_mode_category,
      modePlan.mode_classification_confidence,
      scrubSensitiveText(modePlan.classification_reason || ''),
      modePlan.decisionCategory,
      tripPattern,
      modeSequenceCodes,
      row.geoResolution.precisionClass,
      resultValidStr,
      distCell,
      transitCell,
      walkCell,
      resolved.resultProvider,
      resolved.providerLicenseStatus,
      resolved.completedAt || '',
      resolved.expiresAt || '',
      resolved.validationStatus,
      scrubSensitiveText(resolved.reviewReason),
      resolved.retryable ? 'TRUE' : 'FALSE',
      resolved.resultVersion,
    ]);
    checksumStatusInputs.push({
      respondent_id: row.respondentId,
      calculation_status: resolved.status,
      result_valid: resultValidStr,
      jarak_satu_arah_km: distCell,
      result_version: resolved.resultVersion,
    });

    // Sheet 4: DETAIL_SEGMEN (only real verified/existing segments; NEVER synthetic)
    if (resolved.resultValid && resolved.exportPermitted && resolved.segments.length > 0) {
      for (const seg of resolved.segments) {
        const segKm = metersToKm2Decimals(seg.distanceMeters);
        const planSeg = modePlan.segments.find((ps) => ps.segmentIndex === seg.segmentIndex);
        segmentAoa.push([
          row.respondentId,
          seg.segmentIndex,
          seg.serviceNameObserved || seg.canonicalModeId,
          seg.segmentRole ?? planSeg?.segmentRole ?? 'MAIN_MODE',
          scrubSensitiveText(seg.originLabel),
          scrubSensitiveText(seg.destinationLabel),
          segKm !== null ? segKm : '',
          seg.serviceVerificationStatus === 'SERVICE_UNVERIFIED'
            ? 'SERVICE_UNVERIFIED'
            : seg.transferVerificationStatus === 'TRANSFER_BELUM_TERVERIFIKASI'
              ? 'TRANSFER_UNVERIFIED'
              : seg.status,
          resolved.resultVersion,
        ]);
      }
    }

    // Sheet 5: ANTRIAN_LANJUTAN (summary view of auto-resumable rows)
    if (resolved.isAutoQueueEligible && isPortableStatusAutoResumable(resolved.status)) {
      queueAoa.push([
        row.respondentId,
        scrubSensitiveText(row.geoResolution.originRawCombined),
        scrubSensitiveText(destinationLabel),
        scrubSensitiveText(row.modePlan.modeRaw),
        scrubSensitiveText(normalizedModeStr),
        resolved.status,
        scrubSensitiveText(resolved.queueReason),
      ]);
    } else if (resolved.status !== 'COMPLETED_VALID') {
      // Sheet 6: PERLU_REVIEW (summary view of held/manual-review rows)
      reviewAoa.push([
        row.respondentId,
        scrubSensitiveText(row.geoResolution.originRawCombined),
        scrubSensitiveText(destinationLabel),
        scrubSensitiveText(row.modePlan.modeRaw),
        scrubSensitiveText(resolved.reviewReason || resolved.status),
        scrubSensitiveText(resolved.followUpAction),
      ]);
    }
  }

  const summary = computePortableStatusSummary(snapshot, exportLicensePolicy);
  const checksum = computePackageChecksum({
    datasetId,
    formatVersion: PORTABLE_CHECKPOINT_FORMAT_VERSION,
    masterRows: checksumMasterInputs,
    statusRows: checksumStatusInputs,
  });

  // Sheet 1: PETUNJUK
  const petunjukAoa: Array<Array<string | number>> = [
    ['Parameter', 'Nilai'],
    ['Nama_Aplikasi', APP_NAME],
    ['Tipe_File', PORTABLE_CHECKPOINT_FILE_TYPE],
    ['Format_Version', PORTABLE_CHECKPOINT_FORMAT_VERSION],
    ['Dataset_ID', datasetId],
    ['Nama_File_Sumber', snapshot.metadata.fileName],
    ['Tanggal_Export', exportedAtIso],
    ['Versi_Metodologi', `${POLICY_VERSION} (${ALGORITHM_VERSION})`],
    ['Versi_Skema_Data', `${CACHE_SCHEMA_VERSION} / ${PROVIDER_SCHEMA_VERSION} / ${TRANSIT_REGISTRY_VERSION}`],
    ['Tujuan_Rute', destinationLabel],
    ['Tujuan_Place_ID', destinationPlaceId],
    ['Total_Responden', summary.totalRespondents],
    ['Jumlah_COMPLETED_VALID', summary.completedValid],
    ['Jumlah_NOT_CALCULATED', summary.notCalculated],
    ['Jumlah_FAILED_RETRYABLE', summary.failedRetryable],
    ['Jumlah_INTERRUPTED_RESUMABLE', summary.interruptedResumable],
    ['Jumlah_NEEDS_REVIEW', summary.needsReview + summary.serviceOrTransferUnverified],
    ['Jumlah_FAILED_FINAL', summary.failedFinal],
    ['Jumlah_SIMULATION_ONLY', summary.simulationOnly],
    ['Jumlah_NEEDS_RECALCULATION', summary.needsRecalculation],
    ['Jumlah_PROVIDER_RESULT_NOT_EXPORTABLE', summary.notExportable],
    ['Antrean_Siap_Lanjutkan', summary.autoQueueRespondents],
    ['Export_License_Policy', exportLicensePolicy],
    ['Provider_License_Note', licenseDisclosure],
    ['Package_Checksum', checksum],
    [
      'Catatan_Cara_Import',
      'Buka Trisakti Route Lab di akun Google AI Studio baru -> klik "IMPORT PAKET LANJUTAN (.XLSX)" -> unggah file ini -> periksa preview status -> klik konfirmasi -> atur API key di Pengaturan lingkungan baru -> klik "HITUNG YANG BELUM SELESAI".',
    ],
    [
      'Peringatan_Keamanan_API_Key',
      'API key, secret, token, kredensial, dan raw provider JSON TIDAK ikut diekspor ke dalam file ini. Konfigurasikan Google Maps API key secara terpisah pada secret backend akun/lingkungan tujuan.',
    ],
  ];

  const wb = XLSX.utils.book_new();
  const wsPetunjuk = XLSX.utils.aoa_to_sheet(petunjukAoa);
  const wsMaster = XLSX.utils.aoa_to_sheet(masterAoa);
  const wsStatus = XLSX.utils.aoa_to_sheet(statusAoa);
  const wsSegments = XLSX.utils.aoa_to_sheet(segmentAoa);
  const wsQueue = XLSX.utils.aoa_to_sheet(queueAoa);
  const wsReview = XLSX.utils.aoa_to_sheet(reviewAoa);

  styleSimpleTableSheet(wsPetunjuk, petunjukAoa);
  styleSimpleTableSheet(wsMaster, masterAoa);
  styleSimpleTableSheet(
    wsStatus,
    statusAoa,
    new Set(['jarak_satu_arah_km', 'jarak_transit_km', 'jarak_jalan_kaki_km'])
  );
  styleSimpleTableSheet(wsSegments, segmentAoa, new Set(['segment_distance_km']));
  styleSimpleTableSheet(wsQueue, queueAoa);
  styleSimpleTableSheet(wsReview, reviewAoa);

  XLSX.utils.book_append_sheet(wb, wsPetunjuk, 'PETUNJUK');
  XLSX.utils.book_append_sheet(wb, wsMaster, 'MASTER_RESPONDEN');
  XLSX.utils.book_append_sheet(wb, wsStatus, 'STATUS_PERHITUNGAN');
  XLSX.utils.book_append_sheet(wb, wsSegments, 'DETAIL_SEGMEN');
  XLSX.utils.book_append_sheet(wb, wsQueue, 'ANTRIAN_LANJUTAN');
  XLSX.utils.book_append_sheet(wb, wsReview, 'PERLU_REVIEW');

  const outArr = XLSX.write(wb, {type: 'array', bookType: 'xlsx'}) as ArrayBuffer;
  const buffer = new Uint8Array(outArr);

  // Self-validation (Section F.6): verify workbook re-opens cleanly & zero raw API keys leaked
  const reopen = XLSX.read(buffer, {type: 'array'});
  for (const required of PORTABLE_REQUIRED_SHEETS) {
    if (!reopen.SheetNames.includes(required)) {
      throw new Error(`Validasi ekspor gagal: sheet wajib "${required}" hilang.`);
    }
    const csvSample = XLSX.utils.sheet_to_csv(reopen.Sheets[required]);
    if (RAW_KEY_PATTERN.test(csvSample)) {
      throw new Error('Keamanan gagal: terdeteksi pola API key mentah pada file Paket Lanjutan.');
    }
  }

  const fileName = `TRISAKTI_ROUTE_LAB_PAKET_LANJUTAN_${sanitizeIdForFilename(
    datasetId
  )}_${formatFilenameTimestamp(exportedAtIso)}.xlsx`;

  return {
    fileName,
    datasetId,
    checksum,
    workbook: wb,
    buffer,
    summary,
    exportLicensePolicy,
    licenseDisclosure,
  };
}

// ============================================================================
// 4. IMPORT, VALIDATE, DETECT CHANGES/CONFLICTS & MERGE (SECTION D, E, G)
// ============================================================================

export interface ParsedPortableStatusRow {
  datasetId: string;
  respondentId: string;
  calculationStatus: PortableCalculationStatus;
  routeInputSignature: string;
  normalizedMode: string;
  decisionType: string;
  tripPattern: string;
  modeSequence: string;
  originQuality: string;
  resultValid: boolean;
  distanceOneWayKm: number | null;
  transitKm: number | null;
  walkingKm: number | null;
  resultProvider: string;
  providerLicenseStatus: string;
  completedAt: string | null;
  expiresAt: string | null;
  validationStatus: string;
  reviewReason: string;
  retryable: boolean;
  resultVersion: number;
}

export interface ParsedPortableSegmentRow {
  respondentId: string;
  segmentNumber: number;
  segmentMode: string;
  segmentOrigin: string;
  segmentDestination: string;
  segmentDistanceKm: number | null;
  segmentValidationStatus: string;
  segmentResultVersion: number;
}

export interface ParsedPortableMasterRow {
  datasetId: string;
  respondentId: string;
  sourceRowNumber: number;
  originRaw: string;
  subdistrictRaw: string;
  cityRegencyRaw: string;
  modePrimaryRaw: string;
  modeOutbound1Raw: string;
  modeOutboundTransitRaw: string;
  destinationLabel: string;
  weeklyFrequencyRaw: string;
  energyCategoryRaw: string;
  sourceRowHash: string;
  routingInputHash: string;
  masterRecordVersion: number;
  extraRawCells: Record<string, string>;
}

export interface PortableImportPreview {
  valid: boolean;
  fileName: string;
  datasetId: string;
  sourceFileName: string;
  formatVersion: string;
  exportedAt: string;
  exportLicensePolicy: ProviderExportLicensePolicy;
  licenseDisclosure: string;
  checksumVerified: boolean;
  isSameDatasetAsActive: boolean;
  totalRespondents: number;
  completedValidSkipped: number;
  notCalculatedQueued: number;
  failedRetryableQueued: number;
  interruptedResumableQueued: number;
  simulationRecalcQueued: number;
  needsRecalculationQueued: number;
  needsReviewHeld: number;
  failedFinalHeld: number;
  notExportableHeld: number;
  nonRoutingFieldChangesPreserved: number;
  totalAutoQueuedRespondents: number;
  uniqueRouteGroupsTotal: number;
  uniqueRouteGroupsToProcess: number;
  conflicts: PortableImportConflict[];
  warnings: string[];
  /** Internal validated payload carried cleanly to applyPortableCheckpointImport */
  _parsed: {
    petunjukMap: Record<string, string>;
    extraRawHeaders: string[];
    masterRows: ParsedPortableMasterRow[];
    statusByRespondent: Record<string, ParsedPortableStatusRow>;
    segmentsByRespondent: Record<string, ParsedPortableSegmentRow[]>;
  };
}

function parseOptionalNumber(val: unknown): number | null {
  if (val === null || val === undefined || val === '') return null;
  const n = typeof val === 'number' ? val : Number(String(val).replace(',', '.').trim());
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseBoolFlag(val: unknown): boolean {
  if (typeof val === 'boolean') return val;
  const s = String(val ?? '').trim().toUpperCase();
  return s === 'TRUE' || s === '1' || s === 'YA' || s === 'YES';
}

const VALID_PORTABLE_STATUS_SET = new Set<string>([
  'COMPLETED_VALID',
  'NOT_CALCULATED',
  'FAILED_RETRYABLE',
  'INTERRUPTED_RESUMABLE',
  'NEEDS_REVIEW',
  'FAILED_FINAL',
  'SIMULATION_ONLY',
  'SOURCE_DATA_CHANGED',
  'NEEDS_RECALCULATION',
  'SERVICE_UNVERIFIED',
  'TRANSFER_UNVERIFIED',
  'PROVIDER_RESULT_NOT_EXPORTABLE',
]);

export function previewPortableCheckpointImport(params: {
  buffer: ArrayBuffer | Uint8Array;
  fileName: string;
  activeSnapshot: PersistedWorkspaceSnapshot;
}): PortableImportPreview {
  const {buffer, fileName, activeSnapshot} = params;
  const data = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);

  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(data, {type: 'array'});
  } catch {
    throw new Error('File rusak atau bukan workbook Excel (.xlsx) yang valid.');
  }

  // 1. Validate required sheets
  const missingSheets = PORTABLE_REQUIRED_SHEETS.filter((s) => !wb.SheetNames.includes(s));
  if (missingSheets.length > 0) {
    throw new Error(
      `Struktur Paket Lanjutan tidak valid: sheet wajib tidak ditemukan (${missingSheets.join(', ')}). Dataset aktif tidak diubah.`
    );
  }

  // 2. Reject any raw API key inside workbook
  for (const sheetName of wb.SheetNames) {
    const csv = XLSX.utils.sheet_to_csv(wb.Sheets[sheetName]);
    if (RAW_KEY_PATTERN.test(csv)) {
      throw new Error(
        'Import ditolak: file mengandung pola API key mentah. Jangan menyimpan kredensial di file Excel.'
      );
    }
  }

  // 3. Parse PETUNJUK metadata
  const petunjukRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets['PETUNJUK'], {
    defval: '',
  });
  const petunjukMap: Record<string, string> = {};
  for (const r of petunjukRows) {
    const k = String(r['Parameter'] ?? '').trim();
    const v = String(r['Nilai'] ?? '').trim();
    if (k) petunjukMap[k] = v;
  }

  const fileType = petunjukMap['Tipe_File'];
  const formatVersion = petunjukMap['Format_Version'];
  const datasetId = petunjukMap['Dataset_ID'];
  const expectedChecksum = petunjukMap['Package_Checksum'];

  if (fileType !== PORTABLE_CHECKPOINT_FILE_TYPE) {
    throw new Error(
      `Tipe file tidak cocok: ditemukan "${fileType || 'kosong'}", diharapkan "${PORTABLE_CHECKPOINT_FILE_TYPE}". Dataset aktif tidak diubah.`
    );
  }

  if (formatVersion !== PORTABLE_CHECKPOINT_FORMAT_VERSION) {
    throw new Error(
      `Versi format Paket Lanjutan tidak dikenal ("${formatVersion || 'kosong'}"). Versi yang didukung: ${PORTABLE_CHECKPOINT_FORMAT_VERSION}. Dataset aktif tidak diubah.`
    );
  }

  if (!datasetId) {
    throw new Error('Metadata Dataset_ID kosong pada sheet PETUNJUK. Import dibatalkan.');
  }

  // 4. Parse MASTER_RESPONDEN
  const masterSheetAoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets['MASTER_RESPONDEN'], {
    header: 1,
    defval: '',
  });
  if (masterSheetAoa.length < 2) {
    throw new Error('Sheet MASTER_RESPONDEN kosong (tidak ada baris responden).');
  }
  const masterHeaderRow = (masterSheetAoa[0] || []).map((h) => String(h ?? '').trim());
  const requiredMasterCols = [
    'dataset_id',
    'respondent_id',
    'alamat_asal_mentah',
    'moda_mentah',
    'source_row_hash',
  ];
  const missingMasterCols = requiredMasterCols.filter((c) => !masterHeaderRow.includes(c));
  if (missingMasterCols.length > 0) {
    throw new Error(
      `Kolom wajib hilang di MASTER_RESPONDEN: ${missingMasterCols.join(', ')}. Import dibatalkan.`
    );
  }

  const fixedMasterSet = new Set([
    'dataset_id',
    'respondent_id',
    'source_row_number',
    'alamat_asal_mentah',
    'kecamatan_mentah',
    'kota_kabupaten_mentah',
    'moda_mentah',
    'moda_pergi_detail_1',
    'moda_transit_pergi',
    'tujuan',
    'frekuensi_mingguan',
    'kategori_energi',
    'source_row_hash',
    'routing_input_hash',
    'master_record_version',
  ]);
  const extraRawHeaders = masterHeaderRow.filter((h) => h && !fixedMasterSet.has(h));

  const masterObjs = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    wb.Sheets['MASTER_RESPONDEN'],
    {defval: ''}
  );
  const masterRows: ParsedPortableMasterRow[] = [];
  const seenMasterIds = new Set<string>();

  for (let i = 0; i < masterObjs.length; i++) {
    const obj = masterObjs[i];
    const respId = String(obj['respondent_id'] ?? '').trim();
    if (!respId) {
      throw new Error(`Baris ke-${i + 2} di MASTER_RESPONDEN tidak memiliki respondent_id.`);
    }
    if (seenMasterIds.has(respId)) {
      throw new Error(
        `Duplikasi respondent_id "${respId}" ditemukan di MASTER_RESPONDEN. Import ditolak demi mencegah duplikasi.`
      );
    }
    seenMasterIds.add(respId);

    const extraRawCells: Record<string, string> = {};
    for (const h of extraRawHeaders) {
      extraRawCells[h] = String(obj[h] ?? '');
    }

    masterRows.push({
      datasetId: String(obj['dataset_id'] ?? datasetId).trim() || datasetId,
      respondentId: respId,
      sourceRowNumber: Number(obj['source_row_number']) || i + 2,
      originRaw: String(obj['alamat_asal_mentah'] ?? ''),
      subdistrictRaw: String(obj['kecamatan_mentah'] ?? ''),
      cityRegencyRaw: String(obj['kota_kabupaten_mentah'] ?? ''),
      modePrimaryRaw: String(obj['moda_mentah'] ?? ''),
      modeOutbound1Raw: String(obj['moda_pergi_detail_1'] ?? ''),
      modeOutboundTransitRaw: String(obj['moda_transit_pergi'] ?? ''),
      destinationLabel: String(obj['tujuan'] ?? ''),
      weeklyFrequencyRaw: String(obj['frekuensi_mingguan'] ?? ''),
      energyCategoryRaw: String(obj['kategori_energi'] ?? ''),
      sourceRowHash: String(obj['source_row_hash'] ?? '').trim(),
      routingInputHash: String(obj['routing_input_hash'] ?? '').trim(),
      masterRecordVersion: Number(obj['master_record_version']) || 1,
      extraRawCells,
    });
  }

  // 5. Parse STATUS_PERHITUNGAN
  const statusObjs = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    wb.Sheets['STATUS_PERHITUNGAN'],
    {defval: ''}
  );
  const statusByRespondent: Record<string, ParsedPortableStatusRow> = {};
  const checksumStatusInputs: Array<{
    respondent_id: string;
    calculation_status: string;
    result_valid: string;
    jarak_satu_arah_km: string | number;
    result_version: string | number;
  }> = [];

  for (const obj of statusObjs) {
    const respId = String(obj['respondent_id'] ?? '').trim();
    if (!respId) continue;
    if (!seenMasterIds.has(respId)) {
      throw new Error(
        `Inkonsistensi integritas: respondent_id "${respId}" pada STATUS_PERHITUNGAN tidak ditemukan di MASTER_RESPONDEN.`
      );
    }
    const rawStatus = String(obj['calculation_status'] ?? '').trim();
    if (!VALID_PORTABLE_STATUS_SET.has(rawStatus)) {
      throw new Error(
        `Status perhitungan tidak dikenal ("${rawStatus}") untuk respondent_id "${respId}".`
      );
    }

    const distKm = parseOptionalNumber(obj['jarak_satu_arah_km']);
    const resultValid = parseBoolFlag(obj['result_valid']);
    const resultVersion = Number(obj['result_version']) || 1;
    const rawDistForChecksum =
      obj['jarak_satu_arah_km'] === '' || obj['jarak_satu_arah_km'] === null || obj['jarak_satu_arah_km'] === undefined
        ? ''
        : distKm ?? '';

    const parsedStatus: ParsedPortableStatusRow = {
      datasetId: String(obj['dataset_id'] ?? datasetId).trim() || datasetId,
      respondentId: respId,
      calculationStatus: rawStatus as PortableCalculationStatus,
      routeInputSignature: String(obj['route_input_signature'] ?? '').trim(),
      normalizedMode: String(obj['normalized_mode'] ?? ''),
      decisionType: String(obj['decision_type'] ?? ''),
      tripPattern: String(obj['pola_perjalanan'] ?? 'TUNGGAL'),
      modeSequence: String(obj['urutan_moda'] ?? ''),
      originQuality: String(obj['origin_quality'] ?? ''),
      resultValid,
      distanceOneWayKm: distKm,
      transitKm: parseOptionalNumber(obj['jarak_transit_km']),
      walkingKm: parseOptionalNumber(obj['jarak_jalan_kaki_km']),
      resultProvider: String(obj['result_provider'] ?? 'NONE'),
      providerLicenseStatus: String(obj['provider_license_status'] ?? ''),
      completedAt: String(obj['calculation_completed_at'] ?? '').trim() || null,
      expiresAt: String(obj['cache_expires_at'] ?? '').trim() || null,
      validationStatus: String(obj['validation_status'] ?? ''),
      reviewReason: String(obj['review_reason'] ?? ''),
      retryable: parseBoolFlag(obj['retryable']),
      resultVersion,
    };

    statusByRespondent[respId] = parsedStatus;
    checksumStatusInputs.push({
      respondent_id: respId,
      calculation_status: rawStatus,
      result_valid: resultValid ? 'TRUE' : 'FALSE',
      jarak_satu_arah_km: rawDistForChecksum,
      result_version: resultVersion,
    });
  }

  for (const m of masterRows) {
    if (!statusByRespondent[m.respondentId]) {
      throw new Error(
        `Integritas gagal: respondent_id "${m.respondentId}" tidak memiliki baris di STATUS_PERHITUNGAN.`
      );
    }
  }

  // 6. Verify Package Checksum (reject corrupted or tampered files!)
  const recomputedChecksum = computePackageChecksum({
    datasetId,
    formatVersion,
    masterRows: masterRows.map((m) => ({
      respondent_id: m.respondentId,
      source_row_hash: m.sourceRowHash,
      routing_input_hash: m.routingInputHash,
    })),
    statusRows: checksumStatusInputs,
  });

  if (!expectedChecksum || recomputedChecksum !== expectedChecksum) {
    throw new Error(
      `Checksum Paket Lanjutan tidak cocok (diharapkan ${expectedChecksum || 'kosong'}, hasil verifikasi ${recomputedChecksum}). File mungkin rusak atau dimodifikasi manual secara tidak sah. Dataset aktif tidak diubah.`
    );
  }

  // 7. Parse DETAIL_SEGMEN
  const segObjs = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets['DETAIL_SEGMEN'], {
    defval: '',
  });
  const segmentsByRespondent: Record<string, ParsedPortableSegmentRow[]> = {};
  for (const obj of segObjs) {
    const respId = String(obj['respondent_id'] ?? '').trim();
    if (!respId) continue;
    if (!segmentsByRespondent[respId]) segmentsByRespondent[respId] = [];
    segmentsByRespondent[respId].push({
      respondentId: respId,
      segmentNumber: Number(obj['segment_number']) || segmentsByRespondent[respId].length + 1,
      segmentMode: String(obj['segment_mode'] ?? ''),
      segmentOrigin: String(obj['segment_origin'] ?? ''),
      segmentDestination: String(obj['segment_destination'] ?? ''),
      segmentDistanceKm: parseOptionalNumber(obj['segment_distance_km']),
      segmentValidationStatus: String(obj['segment_validation_status'] ?? 'COMPLETED'),
      segmentResultVersion: Number(obj['segment_result_version']) || 1,
    });
  }

  // 8. Analyze merge impact & conflicts against activeSnapshot (WITHOUT mutating activeSnapshot!)
  const activeDatasetId = getEffectiveDatasetId(activeSnapshot);
  const hasActiveData = Boolean(activeSnapshot.metadata && activeSnapshot.rows.length > 0);
  const isSameDatasetAsActive = hasActiveData && activeDatasetId === datasetId;

  const activeRowById = new Map<string, NormalizedRespondentRow>();
  const activeGroupById = new Map<string, RouteGroup>();
  if (isSameDatasetAsActive) {
    for (const r of activeSnapshot.rows) activeRowById.set(r.respondentId, r);
    for (const g of activeSnapshot.routeGroups) activeGroupById.set(g.routeGroupId, g);
  }

  const destinationPlaceId = activeSnapshot.settings.destination.placeId;
  const conflicts: PortableImportConflict[] = [];
  const warnings: string[] = [];

  let completedValidSkipped = 0;
  let notCalculatedQueued = 0;
  let failedRetryableQueued = 0;
  let interruptedResumableQueued = 0;
  let simulationRecalcQueued = 0;
  let needsRecalculationQueued = 0;
  let needsReviewHeld = 0;
  let failedFinalHeld = 0;
  let notExportableHeld = 0;
  let nonRoutingFieldChangesPreserved = 0;

  const uniqueRoutingSigsAll = new Set<string>();
  const uniqueRoutingSigsToProcess = new Set<string>();

  for (const m of masterRows) {
    const impStatus = statusByRespondent[m.respondentId];
    const currentRoutingHash = computeRoutingInputHash({
      originRaw: m.originRaw,
      subdistrictRaw: m.subdistrictRaw,
      cityRegencyRaw: m.cityRegencyRaw,
      modePrimaryRaw: m.modePrimaryRaw,
      modeOutbound1Raw: m.modeOutbound1Raw,
      modeOutboundTransitRaw: m.modeOutboundTransitRaw,
      modeOutboundExtraColumns: [],
      destinationPlaceId,
    });
    uniqueRoutingSigsAll.add(currentRoutingHash);

    const activeRow = isSameDatasetAsActive ? activeRowById.get(m.respondentId) || null : null;
    const activeState = activeRow
      ? resolvePortableRespondentState({
          row: activeRow,
          group: activeGroupById.get(activeRow.routeGroupId) || null,
          job: activeSnapshot.jobs[activeRow.routeGroupId] || null,
          result: activeSnapshot.results[activeRow.routeFingerprint] || null,
          destinationPlaceId,
          override: activeSnapshot.portableState?.respondentMeta[m.respondentId],
          exportLicensePolicy:
            activeSnapshot.portableState?.exportLicensePolicy || 'TEMPORARY_CHECKPOINT_30D',
        })
      : null;

    // Check routing field change vs non-routing field change
    const activeRoutingChanged =
      Boolean(activeState) && activeState!.routingInputHash !== currentRoutingHash;
    const activeNonRoutingChanged =
      Boolean(activeState) &&
      !activeRoutingChanged &&
      activeState!.sourceRowHash !== m.sourceRowHash;

    if (activeNonRoutingChanged && activeState?.status === 'COMPLETED_VALID') {
      nonRoutingFieldChangesPreserved++;
    }

    const impIsCompletedValid =
      impStatus.calculationStatus === 'COMPLETED_VALID' &&
      impStatus.resultValid &&
      impStatus.distanceOneWayKm !== null &&
      impStatus.resultProvider !== 'DRY_RUN_MOCK';

    const activeIsCompletedValid = Boolean(activeState && activeState.status === 'COMPLETED_VALID');

    // Conflict check (Requirement E.10 & TEST 5):
    // Both active & imported have COMPLETED_VALID for same respondent & unchanged routing input,
    // but their valid distances differ!
    if (
      activeIsCompletedValid &&
      impIsCompletedValid &&
      !activeRoutingChanged &&
      activeState!.distanceOneWayKm !== null &&
      impStatus.distanceOneWayKm !== null &&
      Math.abs(activeState!.distanceOneWayKm - impStatus.distanceOneWayKm) >= 0.01
    ) {
      const existingTs = Date.parse(activeState!.completedAt || '') || 0;
      const importedTs = Date.parse(impStatus.completedAt || '') || 0;
      const recommended: 'KEEP_EXISTING' | 'USE_IMPORTED' =
        impStatus.resultVersion > activeState!.resultVersion || importedTs > existingTs
          ? 'USE_IMPORTED'
          : 'KEEP_EXISTING';
      conflicts.push({
        respondentId: m.respondentId,
        datasetId,
        existingDistanceKm: activeState!.distanceOneWayKm,
        existingCompletedAt: activeState!.completedAt || '—',
        existingResultVersion: activeState!.resultVersion,
        existingProvider: activeState!.resultProvider,
        importedDistanceKm: impStatus.distanceOneWayKm,
        importedCompletedAt: impStatus.completedAt || '—',
        importedResultVersion: impStatus.resultVersion,
        importedProvider: impStatus.resultProvider,
        recommendedResolution: recommended,
        reason: `Hasil valid berbeda untuk ${m.respondentId}: workspace aktif ${activeState!.distanceOneWayKm.toFixed(2)} km vs file import ${impStatus.distanceOneWayKm.toFixed(2)} km.`,
      });
      completedValidSkipped++;
      continue;
    }

    // Rule E.12: If routing input changed on an existing active respondent -> NEEDS_RECALCULATION
    if (activeRoutingChanged && !impIsCompletedValid) {
      needsRecalculationQueued++;
      uniqueRoutingSigsToProcess.add(currentRoutingHash);
      continue;
    }

    // Rule E.8: COMPLETED_VALID is NEVER overwritten by lower status!
    if ((activeIsCompletedValid && !activeRoutingChanged) || impIsCompletedValid) {
      completedValidSkipped++;
      continue;
    }

    // Classify remaining statuses deterministically (Section D)
    const st = impStatus.calculationStatus;
    if (st === 'NOT_CALCULATED') {
      notCalculatedQueued++;
      uniqueRoutingSigsToProcess.add(currentRoutingHash);
    } else if (st === 'FAILED_RETRYABLE') {
      if (impStatus.retryable) {
        failedRetryableQueued++;
        uniqueRoutingSigsToProcess.add(currentRoutingHash);
      } else {
        failedFinalHeld++;
      }
    } else if (st === 'INTERRUPTED_RESUMABLE') {
      interruptedResumableQueued++;
      uniqueRoutingSigsToProcess.add(currentRoutingHash);
    } else if (st === 'SIMULATION_ONLY') {
      // Only queue if origin & mode are clear enough
      const geo = resolveGeographicOrigin({
        originRaw: m.originRaw,
        subdistrictRaw: m.subdistrictRaw,
        cityRegencyRaw: m.cityRegencyRaw,
      });
      const mode = parseRespondentModePlan({
        modePrimaryRaw: m.modePrimaryRaw,
        modeOutbound1Raw: m.modeOutbound1Raw,
        modeOutboundTransitRaw: m.modeOutboundTransitRaw,
      });
      if (!geo.isBlockedPlaceholder && !geo.requiresReview && mode.decisionCategory !== 'AMBIGUOUS' && mode.decisionCategory !== 'UNRESOLVED') {
        simulationRecalcQueued++;
        uniqueRoutingSigsToProcess.add(currentRoutingHash);
      } else {
        needsReviewHeld++;
      }
    } else if (st === 'SOURCE_DATA_CHANGED' || st === 'NEEDS_RECALCULATION') {
      needsRecalculationQueued++;
      uniqueRoutingSigsToProcess.add(currentRoutingHash);
    } else if (st === 'FAILED_FINAL') {
      failedFinalHeld++;
    } else if (st === 'PROVIDER_RESULT_NOT_EXPORTABLE') {
      notExportableHeld++;
    } else {
      // NEEDS_REVIEW, SERVICE_UNVERIFIED, TRANSFER_UNVERIFIED
      needsReviewHeld++;
    }
  }

  const exportLicensePolicy =
    (petunjukMap['Export_License_Policy'] as ProviderExportLicensePolicy) ||
    'TEMPORARY_CHECKPOINT_30D';
  const licenseDisclosure =
    petunjukMap['Provider_License_Note'] || buildLicenseDisclosure(exportLicensePolicy);

  if (notExportableHeld > 0) {
    warnings.push(
      `${notExportableHeld} responden berstatus PROVIDER_RESULT_NOT_EXPORTABLE karena pembatasan lisensi/masa berlaku cache; jaraknya tidak ikut berpindah.`
    );
  }
  if (conflicts.length > 0) {
    warnings.push(
      `Ditemukan ${conflicts.length} konflik hasil valid berbeda untuk respondent_id yang sama. Pilih versi yang benar sebelum mengonfirmasi merge.`
    );
  }

  const totalAutoQueuedRespondents =
    notCalculatedQueued +
    failedRetryableQueued +
    interruptedResumableQueued +
    simulationRecalcQueued +
    needsRecalculationQueued;

  return {
    valid: true,
    fileName,
    datasetId,
    sourceFileName: petunjukMap['Nama_File_Sumber'] || fileName,
    formatVersion,
    exportedAt: petunjukMap['Tanggal_Export'] || '',
    exportLicensePolicy,
    licenseDisclosure,
    checksumVerified: true,
    isSameDatasetAsActive,
    totalRespondents: masterRows.length,
    completedValidSkipped,
    notCalculatedQueued,
    failedRetryableQueued,
    interruptedResumableQueued,
    simulationRecalcQueued,
    needsRecalculationQueued,
    needsReviewHeld,
    failedFinalHeld,
    notExportableHeld,
    nonRoutingFieldChangesPreserved,
    totalAutoQueuedRespondents,
    uniqueRouteGroupsTotal: uniqueRoutingSigsAll.size,
    uniqueRouteGroupsToProcess: uniqueRoutingSigsToProcess.size,
    conflicts,
    warnings,
    _parsed: {
      petunjukMap,
      extraRawHeaders,
      masterRows,
      statusByRespondent,
      segmentsByRespondent,
    },
  };
}

export interface ApplyPortableImportOptions {
  conflictResolutions?: Record<string, ConflictResolutionChoice>;
  defaultConflictStrategy?: ConflictResolutionChoice;
}

export interface ApplyPortableImportResult {
  snapshot: PersistedWorkspaceSnapshot;
  preMergeBackupJson: string;
  mergedCount: number;
  skippedCompletedValid: number;
  queuedForCalculation: number;
  conflictsResolved: number;
}

function buildReconstructedMetadata(params: {
  preview: PortableImportPreview;
  rows: NormalizedRespondentRow[];
}): WorkbookImportMetadata {
  const {preview, rows} = params;
  const standardHeaders = [
    'respondent_id',
    'alamat_asal_mentah',
    'kecamatan_mentah',
    'kota_kabupaten_mentah',
    'moda_mentah',
    'moda_pergi_detail_1',
    'moda_transit_pergi',
    'frekuensi_mingguan',
    'kategori_energi',
    ...preview._parsed.extraRawHeaders,
  ];
  const uniqueHeaders = Array.from(new Set(standardHeaders));
  const piiColumnsDetected = uniqueHeaders.filter((h) => isPiiColumnName(h));

  const columnMappings: Record<LogicalColumnRole, {role: LogicalColumnRole; columnName: string | null; confidence: 'HIGH' | 'MEDIUM' | 'LOW' | 'NONE'; reason: string}> = {
    respondentId: {role: 'respondentId', columnName: 'respondent_id', confidence: 'HIGH', reason: 'Dipulihkan dari Paket Lanjutan.'},
    originRaw: {role: 'originRaw', columnName: 'alamat_asal_mentah', confidence: 'HIGH', reason: 'Dipulihkan dari Paket Lanjutan.'},
    subdistrict: {role: 'subdistrict', columnName: 'kecamatan_mentah', confidence: 'HIGH', reason: 'Dipulihkan dari Paket Lanjutan.'},
    cityRegency: {role: 'cityRegency', columnName: 'kota_kabupaten_mentah', confidence: 'HIGH', reason: 'Dipulihkan dari Paket Lanjutan.'},
    modePrimary: {role: 'modePrimary', columnName: 'moda_mentah', confidence: 'HIGH', reason: 'Dipulihkan dari Paket Lanjutan.'},
    modeOutbound1: {role: 'modeOutbound1', columnName: 'moda_pergi_detail_1', confidence: 'HIGH', reason: 'Dipulihkan dari Paket Lanjutan.'},
    modeOutboundTransit: {role: 'modeOutboundTransit', columnName: 'moda_transit_pergi', confidence: 'HIGH', reason: 'Dipulihkan dari Paket Lanjutan.'},
    modeReturnIgnored: {role: 'modeReturnIgnored', columnName: null, confidence: 'NONE', reason: 'Tidak dipakai untuk rute pergi.'},
    energyCategory: {role: 'energyCategory', columnName: 'kategori_energi', confidence: 'MEDIUM', reason: 'Dipulihkan dari Paket Lanjutan.'},
    weeklyFrequency: {role: 'weeklyFrequency', columnName: 'frekuensi_mingguan', confidence: 'MEDIUM', reason: 'Dipulihkan dari Paket Lanjutan.'},
  };

  return {
    datasetFingerprint: preview.datasetId,
    fileName: preview.sourceFileName,
    fileSizeBytes: 0,
    fileExtension: 'xlsx',
    importedAt: new Date().toISOString(),
    sheetNames: ['MASTER_RESPONDEN'],
    selectedSheetName: 'MASTER_RESPONDEN',
    headerRowIndex: 0,
    originalHeaders: uniqueHeaders,
    hasAmbiguousSheetChoice: false,
    sheetCandidates: [],
    hasMacrosOrComplexFeaturesWarning: null,
    columnMappings,
    additionalOutboundModeColumns: [],
    piiColumnsDetected,
    dataQualitySummary: {
      totalDataRows: rows.length,
      generatedIdCount: 0,
      duplicateIdCount: 0,
      emptyOriginCount: rows.filter((r) => !r.geoResolution.originRawCombined).length,
      genericOriginCount: rows.filter((r) => r.geoResolution.isBlockedPlaceholder).length,
      emptyModeCount: rows.filter((r) => !r.modePlan.modeRaw).length,
      modeConflictCount: rows.filter((r) => r.modePlan.hasColumnConflict).length,
      warnings: [],
    },
  };
}

function mapImportedValidationToOutputStatus(
  validationStatus: string,
  originPrecision: string
): OutputCalculationStatus {
  if (
    validationStatus === 'BERHASIL' ||
    validationStatus === 'BERHASIL_GOOGLE_MAPS' ||
    validationStatus === 'BERHASIL_DARI_CACHE' ||
    validationStatus === 'BERHASIL_DENGAN_PROKSI'
  ) {
    return validationStatus;
  }
  if (originPrecision === 'SUBDISTRICT_PROXY' || originPrecision === 'CITY_PROXY') {
    return 'BERHASIL_DENGAN_PROKSI';
  }
  return 'BERHASIL_DARI_CACHE';
}

export function applyPortableCheckpointImport(params: {
  preview: PortableImportPreview;
  activeSnapshot: PersistedWorkspaceSnapshot;
  options?: ApplyPortableImportOptions;
}): ApplyPortableImportResult {
  const {preview, activeSnapshot, options} = params;

  if (!preview.valid || !preview.checksumVerified) {
    throw new Error('Preview Paket Lanjutan tidak valid; import dibatalkan.');
  }

  // Requirement E.10: NEVER silently overwrite conflicts!
  if (preview.conflicts.length > 0) {
    for (const c of preview.conflicts) {
      const choice =
        options?.conflictResolutions?.[c.respondentId] || options?.defaultConflictStrategy;
      if (!choice) {
        throw new Error(
          `Konflik belum diselesaikan untuk respondent_id "${c.respondentId}" (${c.existingDistanceKm} km vs ${c.importedDistanceKm} km). Pilih resolusi konflik terlebih dahulu.`
        );
      }
    }
  }

  // Requirement E.14: Save pre-merge backup snapshot before mutating active state
  const preMergeBackupJson = JSON.stringify({
    backedUpAt: new Date().toISOString(),
    reason: `Pre-merge backup sebelum import ${preview.fileName}`,
    datasetId: getEffectiveDatasetId(activeSnapshot),
    rowCount: activeSnapshot.rows.length,
    resultCount: Object.keys(activeSnapshot.results).length,
    results: activeSnapshot.results,
    jobs: activeSnapshot.jobs,
    portableState: activeSnapshot.portableState,
  });

  const nowIso = new Date().toISOString();
  const isSameDataset = preview.isSameDatasetAsActive;
  const activeRowById = new Map<string, NormalizedRespondentRow>();
  const activeGroupById = new Map<string, RouteGroup>();
  if (isSameDataset) {
    for (const r of activeSnapshot.rows) activeRowById.set(r.respondentId, r);
    for (const g of activeSnapshot.routeGroups) activeGroupById.set(g.routeGroupId, g);
  }

  const destination = activeSnapshot.settings.destination;
  const departureProfileKey = buildDepartureProfileKey(activeSnapshot.settings.departureProfile);

  // Merge respondents strictly by respondent_id (NEVER by row number, zero duplicates!)
  const mergedRowsMap = new Map<string, NormalizedRespondentRow>();
  const respondentMeta: Record<string, PortableRespondentOverride> = {
    ...(isSameDataset ? activeSnapshot.portableState?.respondentMeta || {} : {}),
  };

  // Start with existing active rows if same dataset so no respondent is ever lost
  if (isSameDataset) {
    for (const r of activeSnapshot.rows) {
      mergedRowsMap.set(r.respondentId, r);
    }
  }

  const importedRowsOrder: string[] = [];
  for (let idx = 0; idx < preview._parsed.masterRows.length; idx++) {
    const m = preview._parsed.masterRows[idx];
    importedRowsOrder.push(m.respondentId);

    const existingRow = mergedRowsMap.get(m.respondentId);
    const rawCells: Record<string, string> = {
      ...(existingRow?.rawCells || {}),
      ...m.extraRawCells,
      respondent_id: m.respondentId,
      alamat_asal_mentah: m.originRaw,
      kecamatan_mentah: m.subdistrictRaw,
      kota_kabupaten_mentah: m.cityRegencyRaw,
      moda_mentah: m.modePrimaryRaw,
      moda_pergi_detail_1: m.modeOutbound1Raw,
      moda_transit_pergi: m.modeOutboundTransitRaw,
      frekuensi_mingguan: m.weeklyFrequencyRaw,
      kategori_energi: m.energyCategoryRaw,
    };

    const geoResolution = resolveGeographicOrigin({
      originRaw: m.originRaw,
      subdistrictRaw: m.subdistrictRaw,
      cityRegencyRaw: m.cityRegencyRaw,
    });
    const modePlan = parseRespondentModePlan({
      modePrimaryRaw: m.modePrimaryRaw,
      modeOutbound1Raw: m.modeOutbound1Raw,
      modeOutboundTransitRaw: m.modeOutboundTransitRaw,
    });

    const normalizedRow: NormalizedRespondentRow = {
      rowIndex: existingRow ? existingRow.rowIndex : idx,
      sourceRowNumber: m.sourceRowNumber,
      respondentId: m.respondentId,
      idWasGenerated: false,
      hasDuplicateId: false,
      rawCells,
      originRaw: m.originRaw,
      subdistrictRaw: m.subdistrictRaw,
      cityRegencyRaw: m.cityRegencyRaw,
      modePrimaryRaw: m.modePrimaryRaw,
      modeOutbound1Raw: m.modeOutbound1Raw,
      modeOutboundTransitRaw: m.modeOutboundTransitRaw,
      modeOutboundExtraColumns: [],
      modeReturnIgnoredRaw: existingRow?.modeReturnIgnoredRaw || '',
      energyCategoryRaw: m.energyCategoryRaw,
      weeklyFrequencyRaw: m.weeklyFrequencyRaw,
      modePlan,
      geoResolution,
      routeGroupId: '',
      routeFingerprint: '',
    };

    mergedRowsMap.set(m.respondentId, normalizedRow);
  }

  // Stable deterministic ordering without duplicates
  const finalRowsList: NormalizedRespondentRow[] = [];
  const emitted = new Set<string>();
  for (const rId of importedRowsOrder) {
    const r = mergedRowsMap.get(rId);
    if (r && !emitted.has(rId)) {
      emitted.add(rId);
      finalRowsList.push({...r, rowIndex: finalRowsList.length});
    }
  }
  for (const [rId, r] of mergedRowsMap.entries()) {
    if (!emitted.has(rId)) {
      emitted.add(rId);
      finalRowsList.push({...r, rowIndex: finalRowsList.length});
    }
  }

  // Re-group routes cleanly
  const grouped = buildRouteGroupsFromRows({
    rows: finalRowsList,
    destination,
    departureProfile: activeSnapshot.settings.departureProfile,
    policy: activeSnapshot.settings.policy,
  });

  // Start results map from existing valid results if same dataset
  const mergedResults: Record<string, RouteGroupResult> = isSameDataset
    ? {...activeSnapshot.results}
    : {};
  const mergedJobs: Record<string, RouteJobRecord> = {};

  const rowById = new Map<string, NormalizedRespondentRow>();
  for (const r of grouped.rows) rowById.set(r.respondentId, r);

  const conflictMap = new Map<string, PortableImportConflict>();
  for (const c of preview.conflicts) conflictMap.set(c.respondentId, c);

  let skippedCompletedValid = 0;
  let queuedForCalculation = 0;
  let conflictsResolved = 0;

  // Apply status & results per respondent with strict E.8 protection
  for (const m of preview._parsed.masterRows) {
    const row = rowById.get(m.respondentId);
    if (!row) continue;
    const impStatus = preview._parsed.statusByRespondent[m.respondentId];
    const activeRow = isSameDataset ? activeRowById.get(m.respondentId) || null : null;
    const activeState = activeRow
      ? resolvePortableRespondentState({
          row: activeRow,
          group: activeGroupById.get(activeRow.routeGroupId) || null,
          job: activeSnapshot.jobs[activeRow.routeGroupId] || null,
          result: activeSnapshot.results[activeRow.routeFingerprint] || null,
          destinationPlaceId: destination.placeId,
          override: activeSnapshot.portableState?.respondentMeta[m.respondentId],
          exportLicensePolicy:
            activeSnapshot.portableState?.exportLicensePolicy || 'TEMPORARY_CHECKPOINT_30D',
        })
      : null;

    const currentRoutingHash = computeRoutingInputHash({
      originRaw: row.originRaw,
      subdistrictRaw: row.subdistrictRaw,
      cityRegencyRaw: row.cityRegencyRaw,
      modePrimaryRaw: row.modePrimaryRaw,
      modeOutbound1Raw: row.modeOutbound1Raw,
      modeOutboundTransitRaw: row.modeOutboundTransitRaw,
      modeOutboundExtraColumns: row.modeOutboundExtraColumns,
      destinationPlaceId: destination.placeId,
    });
    const currentSourceHash = computeSourceRowHash(row.rawCells);
    const activeRoutingChanged =
      Boolean(activeState) && activeState!.routingInputHash !== currentRoutingHash;

    const impIsCompletedValid =
      impStatus.calculationStatus === 'COMPLETED_VALID' &&
      impStatus.resultValid &&
      impStatus.distanceOneWayKm !== null &&
      impStatus.resultProvider !== 'DRY_RUN_MOCK';

    const activeIsCompletedValid = Boolean(activeState && activeState.status === 'COMPLETED_VALID');

    // Determine conflict choice if applicable
    const conflict = conflictMap.get(m.respondentId);
    let useImportedValidResult = impIsCompletedValid;
    if (conflict) {
      conflictsResolved++;
      const choice =
        options?.conflictResolutions?.[m.respondentId] ||
        options?.defaultConflictStrategy ||
        conflict.recommendedResolution;
      if (choice === 'KEEP_EXISTING') {
        useImportedValidResult = false;
      } else if (choice === 'USE_IMPORTED') {
        useImportedValidResult = true;
      } else {
        // USE_NEWER_TIMESTAMP
        const exTs = Date.parse(conflict.existingCompletedAt) || 0;
        const imTs = Date.parse(conflict.importedCompletedAt) || 0;
        useImportedValidResult = imTs >= exTs;
      }
    } else if (activeIsCompletedValid && !activeRoutingChanged && !impIsCompletedValid) {
      // Rule E.8: NEVER overwrite existing COMPLETED_VALID with lower status!
      useImportedValidResult = false;
    }

    // If routing changed on an existing active respondent and import did NOT provide a new valid result -> NEEDS_RECALCULATION
    if (activeRoutingChanged && !useImportedValidResult) {
      delete mergedResults[row.routeFingerprint];
      respondentMeta[m.respondentId] = {
        respondentId: m.respondentId,
        forcedStatus: 'NEEDS_RECALCULATION',
        reviewReason: 'Data asal atau moda berubah; perlu hitung ulang.',
        sourceRowHash: currentSourceHash,
        routingInputHash: currentRoutingHash,
        masterRecordVersion: Math.max(m.masterRecordVersion, (activeState?.masterRecordVersion || 1) + 1),
        resultVersion: activeState?.resultVersion || 1,
        updatedAt: nowIso,
      };
      queuedForCalculation++;
      continue;
    }

    if (useImportedValidResult && impStatus.distanceOneWayKm !== null) {
      const distMeters = Math.round(impStatus.distanceOneWayKm * 1000);
      const transitMeters =
        impStatus.transitKm !== null ? Math.round(impStatus.transitKm * 1000) : null;
      const walkMeters =
        impStatus.walkingKm !== null ? Math.round(impStatus.walkingKm * 1000) : null;
      const completedAt = impStatus.completedAt || nowIso;
      const expiresAt =
        impStatus.expiresAt && isCacheEntryFresh(impStatus.expiresAt)
          ? impStatus.expiresAt
          : computeCacheExpiryIso(completedAt, DEFAULT_CACHE_TTL_DAYS);

      const impSegs = preview._parsed.segmentsByRespondent[m.respondentId] || [];
      const reconstructedSegments: RouteSegmentResult[] =
        impSegs.length > 0
          ? impSegs.map((s) => ({
              segmentIndex: s.segmentNumber,
              rawModeText: s.segmentMode,
              canonicalModeId:
                (row.modePlan.segments[s.segmentNumber - 1]?.canonicalModeId as CanonicalModeId) ||
                'UNKNOWN',
              serviceId: row.modePlan.segments[s.segmentNumber - 1]?.serviceId || null,
              serviceNameObserved: s.segmentMode,
              agencyNameObserved: null,
              lineNameObserved: null,
              originLabel: s.segmentOrigin,
              destinationLabel: s.segmentDestination,
              distanceMeters:
                s.segmentDistanceKm !== null ? Math.round(s.segmentDistanceKm * 1000) : null,
              walkingAccessMeters: null,
              transitDistanceMeters: null,
              durationSeconds: null,
              source: 'CACHE_VALID',
              serviceVerificationStatus:
                s.segmentValidationStatus === 'SERVICE_UNVERIFIED'
                  ? 'SERVICE_UNVERIFIED'
                  : 'VERIFIED',
              transferVerificationStatus:
                s.segmentValidationStatus === 'TRANSFER_UNVERIFIED'
                  ? 'TRANSFER_BELUM_TERVERIFIKASI'
                  : impSegs.length > 1
                    ? 'VERIFIED_TRANSFER'
                    : 'NOT_APPLICABLE',
              transferHubName: null,
              transferNote: null,
              status: 'COMPLETED',
              errorMessage: null,
            }))
          : row.modePlan.segments.map((seg) => ({
              segmentIndex: seg.segmentIndex,
              rawModeText: seg.rawSegmentText,
              canonicalModeId: seg.canonicalModeId,
              serviceId: seg.serviceId,
              serviceNameObserved: seg.canonicalLabel,
              agencyNameObserved: null,
              lineNameObserved: null,
              originLabel: row.geoResolution.normalizedQuery || row.geoResolution.originRawCombined,
              destinationLabel: destination.formattedAddress,
              distanceMeters: row.modePlan.segments.length === 1 ? distMeters : null,
              walkingAccessMeters: walkMeters,
              transitDistanceMeters: transitMeters,
              durationSeconds: null,
              source: 'CACHE_VALID',
              serviceVerificationStatus: 'VERIFIED',
              transferVerificationStatus: 'NOT_APPLICABLE',
              transferHubName: null,
              transferNote: null,
              status: 'COMPLETED',
              errorMessage: null,
            }));

      const outStatus = mapImportedValidationToOutputStatus(
        impStatus.validationStatus,
        row.geoResolution.precisionClass
      );
      mergedResults[row.routeFingerprint] = {
        routeGroupId: row.routeGroupId,
        routeFingerprint: row.routeFingerprint,
        status: outStatus,
        source:
          impStatus.resultProvider === 'GOOGLE_MAPS_PLATFORM'
            ? 'CACHE_GOOGLE_MAPS'
            : 'CACHE_VALID',
        cacheLayerHit: 'LAYER_2_INDEXEDDB',
        resolvedOrigin: null,
        destination,
        totalDistanceMeters: distMeters,
        totalDistanceKm: impStatus.distanceOneWayKm,
        transitDistanceMeters: transitMeters,
        walkingDistanceMeters: walkMeters,
        durationSecondsInfoOnly: null,
        segments: reconstructedSegments,
        selectionAudit: null,
        calculatedAt: completedAt,
        expiresAt,
        policyVersion: POLICY_VERSION,
        algorithmVersion: ALGORITHM_VERSION,
        providerSchemaVersion: PROVIDER_SCHEMA_VERSION,
        cacheSchemaVersion: CACHE_SCHEMA_VERSION,
        transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
        departureProfileKey,
        humanReason: `Dipulihkan dari Paket Lanjutan (${preview.fileName}) — valid, dilewati dari request API baru.`,
        notes: [
          `Sumber Paket Lanjutan: ${preview.datasetId} (provider: ${impStatus.resultProvider}, lisensi: ${impStatus.providerLicenseStatus}).`,
        ],
      };

      respondentMeta[m.respondentId] = {
        respondentId: m.respondentId,
        sourceRowHash: currentSourceHash,
        routingInputHash: currentRoutingHash,
        masterRecordVersion: m.masterRecordVersion,
        resultVersion: impStatus.resultVersion,
        updatedAt: nowIso,
      };
      skippedCompletedValid++;
      continue;
    }

    if (activeIsCompletedValid && !activeRoutingChanged) {
      // Keep existing active COMPLETED_VALID intact!
      respondentMeta[m.respondentId] = {
        respondentId: m.respondentId,
        sourceRowHash: currentSourceHash,
        routingInputHash: currentRoutingHash,
        masterRecordVersion: Math.max(m.masterRecordVersion, activeState?.masterRecordVersion || 1),
        resultVersion: activeState?.resultVersion || 1,
        updatedAt: nowIso,
      };
      skippedCompletedValid++;
      continue;
    }

    // Non-valid imported statuses -> set accurate job/override status
    const st = impStatus.calculationStatus;
    respondentMeta[m.respondentId] = {
      respondentId: m.respondentId,
      forcedStatus:
        st === 'FAILED_RETRYABLE' ||
        st === 'FAILED_FINAL' ||
        st === 'INTERRUPTED_RESUMABLE' ||
        st === 'SERVICE_UNVERIFIED' ||
        st === 'TRANSFER_UNVERIFIED' ||
        st === 'PROVIDER_RESULT_NOT_EXPORTABLE' ||
        st === 'NEEDS_RECALCULATION' ||
        st === 'SOURCE_DATA_CHANGED'
          ? st
          : undefined,
      reviewReason: impStatus.reviewReason || null,
      sourceRowHash: currentSourceHash,
      routingInputHash: currentRoutingHash,
      masterRecordVersion: m.masterRecordVersion,
      resultVersion: impStatus.resultVersion,
      updatedAt: nowIso,
    };

    if (st === 'FAILED_RETRYABLE' && impStatus.retryable) {
      mergedJobs[row.routeGroupId] = {
        jobId: `job_${row.routeGroupId}`,
        idempotencyKey: `${preview.datasetId}::${row.routeFingerprint}`,
        datasetFingerprint: preview.datasetId,
        routeGroupId: row.routeGroupId,
        routeFingerprint: row.routeFingerprint,
        status: 'FAILED_RETRYABLE',
        checkpointStage: 'FAILED_RETRYABLE',
        priorityTier: 2,
        attemptCount: 1,
        lastErrorCategory: 'NETWORK_TEMPORARY_ERROR',
        lastErrorMessage: impStatus.reviewReason || 'Gagal sementara pada akun sebelumnya.',
        completedSegmentIndices: [],
        updatedAt: nowIso,
      };
      queuedForCalculation++;
    } else if (st === 'INTERRUPTED_RESUMABLE') {
      const impSegs = preview._parsed.segmentsByRespondent[m.respondentId] || [];
      const completedSegs: RouteSegmentResult[] = [];
      const reconstructedSegs: RouteSegmentResult[] = impSegs.map((s) => {
        const planSeg = row.modePlan.segments[s.segmentNumber - 1];
        const distM =
          s.segmentDistanceKm !== null && Number.isFinite(s.segmentDistanceKm) && s.segmentDistanceKm > 0
            ? Math.round(s.segmentDistanceKm * 1000)
            : null;
        const segCompleted = distM !== null;
        const built: RouteSegmentResult = {
          segmentIndex: s.segmentNumber,
          rawModeText: s.segmentMode,
          canonicalModeId:
            (planSeg?.canonicalModeId as CanonicalModeId) || 'UNKNOWN',
          segmentRole: planSeg?.segmentRole,
          granularRole: planSeg?.granularRole,
          serviceCategory: planSeg?.serviceCategory || null,
          serviceId: planSeg?.serviceId || null,
          serviceNameObserved: s.segmentMode,
          agencyNameObserved: null,
          lineNameObserved: null,
          originLabel: s.segmentOrigin,
          destinationLabel: s.segmentDestination,
          distanceMeters: distM,
          walkingAccessMeters: null,
          transitDistanceMeters: null,
          durationSeconds: null,
          source: segCompleted ? 'CACHE_VALID' : 'NONE',
          serviceVerificationStatus:
            s.segmentValidationStatus === 'SERVICE_UNVERIFIED'
              ? 'SERVICE_UNVERIFIED'
              : segCompleted
                ? 'VERIFIED'
                : 'NOT_APPLICABLE',
          transferVerificationStatus:
            s.segmentValidationStatus === 'TRANSFER_UNVERIFIED'
              ? 'TRANSFER_BELUM_TERVERIFIKASI'
              : impSegs.length > 1 && segCompleted
                ? 'VERIFIED_TRANSFER'
                : 'NOT_APPLICABLE',
          transferHubName: null,
          transferNote: null,
          status: segCompleted ? 'COMPLETED' : 'INCOMPLETE',
          errorMessage: segCompleted ? null : impStatus.reviewReason || 'Segmen belum selesai pada akun sebelumnya.',
        };
        if (segCompleted) {
          completedSegs.push(built);
        }
        return built;
      });

      if (completedSegs.length > 0 && !mergedResults[row.routeFingerprint]) {
        mergedResults[row.routeFingerprint] = {
          routeGroupId: row.routeGroupId,
          routeFingerprint: row.routeFingerprint,
          status: 'PARTIAL_RESULT',
          source: 'CACHE_VALID',
          cacheLayerHit: 'LAYER_2_INDEXEDDB',
          resolvedOrigin: null,
          destination,
          totalDistanceMeters: null,
          totalDistanceKm: null,
          transitDistanceMeters: null,
          walkingDistanceMeters: null,
          durationSecondsInfoOnly: null,
          segments: reconstructedSegs,
          selectionAudit: null,
          calculatedAt: nowIso,
          expiresAt: null,
          policyVersion: POLICY_VERSION,
          algorithmVersion: ALGORITHM_VERSION,
          providerSchemaVersion: PROVIDER_SCHEMA_VERSION,
          cacheSchemaVersion: CACHE_SCHEMA_VERSION,
          transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
          departureProfileKey,
          humanReason:
            impStatus.reviewReason ||
            `Hasil parsial dipulihkan dari Paket Lanjutan (${completedSegs.length} segmen selesai tetap dipertahankan; siap melanjutkan segmen tersisa).`,
          notes: [`Partial segment resume dipulihkan dari ${preview.fileName}.`],
        };
      }

      mergedJobs[row.routeGroupId] = {
        jobId: `job_${row.routeGroupId}`,
        idempotencyKey: `${preview.datasetId}::${row.routeFingerprint}`,
        datasetFingerprint: preview.datasetId,
        routeGroupId: row.routeGroupId,
        routeFingerprint: row.routeFingerprint,
        status: 'PAUSED',
        checkpointStage: completedSegs.length > 0 ? 'SEGMENT_COMPLETED' : 'PENDING',
        priorityTier: 1,
        attemptCount: 0,
        lastErrorCategory: null,
        lastErrorMessage:
          completedSegs.length > 0
            ? `Sebagian segmen tersimpan (${completedSegs.length} segmen); siap dilanjutkan.`
            : 'Terputus saat export pada akun sebelumnya; siap dilanjutkan.',
        completedSegmentIndices: completedSegs.map((s) => s.segmentIndex),
        updatedAt: nowIso,
      };
      queuedForCalculation++;
    } else if (st === 'FAILED_FINAL' || (st === 'FAILED_RETRYABLE' && !impStatus.retryable)) {
      mergedJobs[row.routeGroupId] = {
        jobId: `job_${row.routeGroupId}`,
        idempotencyKey: `${preview.datasetId}::${row.routeFingerprint}`,
        datasetFingerprint: preview.datasetId,
        routeGroupId: row.routeGroupId,
        routeFingerprint: row.routeFingerprint,
        status: 'FAILED_FINAL',
        checkpointStage: 'FAILED_FINAL',
        priorityTier: 4,
        attemptCount: 1,
        lastErrorCategory: 'INVALID_REQUEST',
        lastErrorMessage: impStatus.reviewReason || 'Error final; tidak di-retry otomatis.',
        completedSegmentIndices: [],
        updatedAt: nowIso,
      };
    } else if (
      st === 'SERVICE_UNVERIFIED' ||
      st === 'TRANSFER_UNVERIFIED' ||
      st === 'NEEDS_REVIEW' ||
      st === 'PROVIDER_RESULT_NOT_EXPORTABLE'
    ) {
      if (
        (st === 'SERVICE_UNVERIFIED' || st === 'TRANSFER_UNVERIFIED') &&
        !mergedResults[row.routeFingerprint]
      ) {
        const impSegs = preview._parsed.segmentsByRespondent[m.respondentId] || [];
        const reconstructedSegs: RouteSegmentResult[] = impSegs.map((s) => {
          const planSeg = row.modePlan.segments[s.segmentNumber - 1];
          const distM =
            s.segmentDistanceKm !== null && Number.isFinite(s.segmentDistanceKm) && s.segmentDistanceKm > 0
              ? Math.round(s.segmentDistanceKm * 1000)
              : null;
          return {
            segmentIndex: s.segmentNumber,
            rawModeText: s.segmentMode,
            canonicalModeId:
              (planSeg?.canonicalModeId as CanonicalModeId) || 'UNKNOWN',
            segmentRole: planSeg?.segmentRole,
            granularRole: planSeg?.granularRole,
            serviceCategory: planSeg?.serviceCategory || null,
            serviceId: planSeg?.serviceId || null,
            serviceNameObserved: s.segmentMode,
            agencyNameObserved: null,
            lineNameObserved: null,
            originLabel: s.segmentOrigin,
            destinationLabel: s.segmentDestination,
            distanceMeters: distM,
            walkingAccessMeters: null,
            transitDistanceMeters: null,
            durationSeconds: null,
            source: distM !== null ? 'CACHE_VALID' : 'NONE',
            serviceVerificationStatus:
              s.segmentValidationStatus === 'SERVICE_UNVERIFIED' || st === 'SERVICE_UNVERIFIED'
                ? 'SERVICE_UNVERIFIED'
                : 'VERIFIED',
            serviceVerificationTier:
              s.segmentValidationStatus === 'SERVICE_UNVERIFIED' || st === 'SERVICE_UNVERIFIED'
                ? 'SERVICE_UNVERIFIED'
                : 'NOT_APPLICABLE',
            transferVerificationStatus:
              s.segmentValidationStatus === 'TRANSFER_UNVERIFIED' || st === 'TRANSFER_UNVERIFIED'
                ? 'TRANSFER_BELUM_TERVERIFIKASI'
                : impSegs.length > 1
                  ? 'VERIFIED_TRANSFER'
                  : 'NOT_APPLICABLE',
            hubVerificationTier:
              s.segmentValidationStatus === 'TRANSFER_UNVERIFIED' || st === 'TRANSFER_UNVERIFIED'
                ? 'TRANSFER_UNVERIFIED'
                : 'NOT_APPLICABLE',
            transferHubName: null,
            transferNote: impStatus.reviewReason || null,
            status: distM !== null ? 'COMPLETED' : 'FAILED',
            errorMessage: impStatus.reviewReason || st,
          };
        });
        mergedResults[row.routeFingerprint] = {
          routeGroupId: row.routeGroupId,
          routeFingerprint: row.routeFingerprint,
          status: st === 'TRANSFER_UNVERIFIED' ? 'TRANSFER_BELUM_TERVERIFIKASI' : 'SERVICE_UNVERIFIED',
          source: 'NONE',
          resolvedOrigin: null,
          destination,
          totalDistanceMeters: null,
          totalDistanceKm: null,
          transitDistanceMeters: null,
          walkingDistanceMeters: null,
          durationSecondsInfoOnly: null,
          segments: reconstructedSegs,
          selectionAudit: null,
          calculatedAt: nowIso,
          expiresAt: null,
          policyVersion: POLICY_VERSION,
          algorithmVersion: ALGORITHM_VERSION,
          providerSchemaVersion: PROVIDER_SCHEMA_VERSION,
          cacheSchemaVersion: CACHE_SCHEMA_VERSION,
          transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
          departureProfileKey,
          humanReason: impStatus.reviewReason || st,
          notes: [`Status tertahan (${st}) dipulihkan dari ${preview.fileName}; siap dibuka ulang via REPROCESS HELD TRANSIT ROUTES.`],
        };
      }

      mergedJobs[row.routeGroupId] = {
        jobId: `job_${row.routeGroupId}`,
        idempotencyKey: `${preview.datasetId}::${row.routeFingerprint}`,
        datasetFingerprint: preview.datasetId,
        routeGroupId: row.routeGroupId,
        routeFingerprint: row.routeFingerprint,
        status: 'NEEDS_REVIEW',
        checkpointStage: 'NEEDS_REVIEW',
        priorityTier: 4,
        attemptCount: 0,
        lastErrorCategory: null,
        lastErrorMessage: impStatus.reviewReason || st,
        completedSegmentIndices: [],
        updatedAt: nowIso,
      };
    } else if (st === 'NOT_CALCULATED' || st === 'SIMULATION_ONLY' || st === 'NEEDS_RECALCULATION' || st === 'SOURCE_DATA_CHANGED') {
      // Clear any stale dry-run/non-valid result on this fingerprint so LIVE queue runs it cleanly
      const curRes = mergedResults[row.routeFingerprint];
      if (curRes && (!isOfficialValidStatus(curRes.status) || curRes.source === 'DRY_RUN_MOCK')) {
        delete mergedResults[row.routeFingerprint];
      }
      if (row.geoResolution.isBlockedPlaceholder || row.geoResolution.requiresReview || row.modePlan.decisionCategory === 'AMBIGUOUS' || row.modePlan.decisionCategory === 'UNRESOLVED') {
        mergedJobs[row.routeGroupId] = {
          jobId: `job_${row.routeGroupId}`,
          idempotencyKey: `${preview.datasetId}::${row.routeFingerprint}`,
          datasetFingerprint: preview.datasetId,
          routeGroupId: row.routeGroupId,
          routeFingerprint: row.routeFingerprint,
          status: 'NEEDS_REVIEW',
          checkpointStage: 'NEEDS_REVIEW',
          priorityTier: 4,
          attemptCount: 0,
          lastErrorCategory: null,
          lastErrorMessage: 'Input belum cukup jelas untuk dihitung otomatis.',
          completedSegmentIndices: [],
          updatedAt: nowIso,
        };
      } else {
        queuedForCalculation++;
      }
    }
  }

  // Reconcile all jobs cleanly (COMPLETED_VALID -> COMPLETED_FROM_CACHE, READY -> auto queue, FAILED_FINAL / NEEDS_REVIEW -> held)
  const finalJobs = initializeJobsForGroups({
    datasetFingerprint: preview.datasetId,
    routeGroups: grouped.routeGroups,
    existingJobs: {
      ...(isSameDataset ? activeSnapshot.jobs : {}),
      ...mergedJobs,
    },
    results: mergedResults,
    destination,
  });

  const nextMetadata =
    isSameDataset && activeSnapshot.metadata
      ? {
          ...activeSnapshot.metadata,
          datasetFingerprint: preview.datasetId,
          dataQualitySummary: {
            ...activeSnapshot.metadata.dataQualitySummary,
            totalDataRows: grouped.rows.length,
          },
        }
      : buildReconstructedMetadata({preview, rows: grouped.rows});

  const preCursorSnapshot: PersistedWorkspaceSnapshot = {
    ...activeSnapshot,
    metadata: nextMetadata,
    rows: grouped.rows,
    routeGroups: grouped.routeGroups,
    jobs: finalJobs,
    results: mergedResults,
  };
  const cursor = computeRespondentCheckpointCursor(preCursorSnapshot);
  const queueCounts = computeRespondentQueueCounts(preCursorSnapshot);
  const pendingJobCount = Object.values(finalJobs).filter((j) =>
    isResumableJobStatus(j.status)
  ).length;
  const hasQueuedWork = queuedForCalculation > 0 || pendingJobCount > 0;
  const importPauseMsg = hasQueuedWork
    ? `Diimpor dari Paket Lanjutan (${preview.fileName}). ${skippedCompletedValid} hasil valid dilewati; siap melanjutkan dari responden ${cursor.nextPendingRespondentId || 'berikutnya'}.`
    : null;

  const nextSnapshot: PersistedWorkspaceSnapshot = {
    ...preCursorSnapshot,
    checkpoint: {
      datasetFingerprint: preview.datasetId,
      updatedAt: nowIso,
      batchState: hasQueuedWork ? 'PAUSED' : 'COMPLETED',
      pauseReason: importPauseMsg,
      completedJobs: Object.values(finalJobs).filter((j) => j.status === 'COMPLETED').length,
      cacheHitJobs: Object.values(finalJobs).filter((j) => j.status === 'COMPLETED_FROM_CACHE').length,
      reviewJobs: Object.values(finalJobs).filter((j) => j.status === 'NEEDS_REVIEW').length,
      skippedJobs: Object.values(finalJobs).filter((j) => j.status === 'SKIPPED').length,
      failedJobs: Object.values(finalJobs).filter(
        (j) => j.status === 'FAILED_RETRYABLE' || j.status === 'FAILED_FINAL'
      ).length,
      pendingJobs: pendingJobCount,
      physicalRequestsUsedInScope: 0,
      physicalPlacesRequestsUsed: 0,
      physicalRoutesRequestsUsed: 0,
      billableElementsUsedInScope: 0,
      providerProjectScopeId: `${activeSnapshot.settings.providerProjectScopeLabel}#v${activeSnapshot.settings.providerConnectionVersion}`,
      activeSlotId: activeSnapshot.settings.activeSlotId,
      activeSlotAlias: activeSnapshot.settings.providerProjectScopeLabel,
      lastCompletedRespondentId: cursor.lastCompletedRespondentId,
      lastCompletedRouteGroupId: cursor.lastCompletedRouteGroupId,
      nextPendingRespondentId: cursor.nextPendingRespondentId,
      nextPendingRouteGroupId: cursor.nextPendingRouteGroupId,
      currentBatchIndex: 0,
      totalBatches: Math.max(1, Math.ceil(pendingJobCount / 25)),
      stopReasonCode: hasQueuedWork ? 'USER_PAUSED' : 'NONE',
      stopReasonMessage: importPauseMsg,
      canAutoContinue: hasQueuedWork,
      requiredAction: hasQueuedWork
        ? 'Pastikan slot API aktif teruji sehat lalu klik LANJUTKAN PERHITUNGAN.'
        : 'Tidak ada tindakan yang diperlukan.',
      queueCounts,
    },
    portableState: {
      datasetId: preview.datasetId,
      lastExportedAt: activeSnapshot.portableState?.lastExportedAt || null,
      lastImportedAt: nowIso,
      lastImportedFileName: preview.fileName,
      exportLicensePolicy: preview.exportLicensePolicy,
      respondentMeta,
      preMergeBackupCount: (activeSnapshot.portableState?.preMergeBackupCount || 0) + 1,
    },
    auditEvents: [
      ...activeSnapshot.auditEvents.slice(-150),
      {
        id: `evt_imp_${Date.now()}`,
        timestamp: nowIso,
        datasetFingerprint: preview.datasetId,
        jobId: null,
        routeGroupId: null,
        action: 'PORTABLE_CHECKPOINT_IMPORTED',
        result: 'SUCCESS',
        errorCategory: null,
        retryCount: 0,
        source: 'SYSTEM',
        message: scrubSensitiveText(
          `Import Paket Lanjutan "${preview.fileName}": ${grouped.rows.length} responden, ${skippedCompletedValid} COMPLETED_VALID dilewati, ${queuedForCalculation} masuk antrean, ${conflictsResolved} konflik diselesaikan.`
        ),
      },
    ],
  };

  return {
    snapshot: nextSnapshot,
    preMergeBackupJson,
    mergedCount: grouped.rows.length,
    skippedCompletedValid,
    queuedForCalculation,
    conflictsResolved,
  };
}
