import {
  ALGORITHM_VERSION,
  CACHE_SCHEMA_VERSION,
  DEFAULT_CACHE_TTL_DAYS,
  POLICY_VERSION,
  PROVIDER_SCHEMA_VERSION,
  TRANSIT_REGISTRY_VERSION,
  type ApiSlotId,
  type AuditEventRecord,
  type CanonicalPlace,
  type LegacyCacheEntryValidation,
  type LegacyCacheImportReport,
  type NonSecretAppSettings,
  type OutputCalculationStatus,
  type PersistedWorkspaceSnapshot,
  type PhysicalApiLogRecord,
  type PreflightSummary,
  type ProviderErrorCategory,
  type ResultSourceType,
  type RouteGroup,
  type RouteGroupResult,
  type RouteJobRecord,
  type RouteSegmentResult,
  type SlotSwitchAuditRecord,
  type WorkspaceCheckpoint,
} from '../domain/types';
import {
  ProviderGatewayError,
  computeCacheExpiryIso,
  executeMultimodalSequence,
  scrubSensitiveText,
  type RouteProviderGateway,
} from '../provider/googleMapsGateway';
import {metersToKm2Decimals, validateNetworkDistance} from '../routing/distanceValidation';
import {buildPlaceQueryFingerprint} from '../routing/routeGrouping';
import {buildDepartureProfileKey, selectBestRouteCandidate} from '../routing/routePolicy';
import type {WorkspaceRepository} from '../storage/indexedDbRepository';
import type {SeedRouteCacheStore} from '../storage/seedCacheService';

export function isCacheEntryFresh(expiresAt: string | null | undefined, nowMs = Date.now()): boolean {
  if (!expiresAt) return false;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) && parsed > nowMs;
}

export function isOfficialValidStatus(status: OutputCalculationStatus | undefined): boolean {
  return (
    status === 'BERHASIL' ||
    status === 'BERHASIL_GOOGLE_MAPS' ||
    status === 'BERHASIL_DARI_CACHE' ||
    status === 'BERHASIL_DENGAN_PROKSI'
  );
}

/**
 * Strictly checks whether a RouteGroupResult is eligible for Layer 2 IndexedDB cache reuse.
 * MASTER COMMAND §3 & §8:
 * - DRY_RUN_MOCK / SIMULASI_BUKAN_HASIL_VALID MUST NEVER be treated as valid cache!
 * - Must have positive numeric network distance and valid 30-day TTL!
 */
export function isReusableValidCacheResult(
  result: RouteGroupResult | undefined,
  nowMs = Date.now()
): result is RouteGroupResult {
  if (!result) return false;
  if (result.source === 'DRY_RUN_MOCK') return false;
  if (result.status === 'SIMULASI_BUKAN_HASIL_VALID') return false;
  if (!isOfficialValidStatus(result.status)) return false;
  if (result.totalDistanceMeters === null || !Number.isFinite(result.totalDistanceMeters) || result.totalDistanceMeters <= 0) {
    return false;
  }
  return isCacheEntryFresh(result.expiresAt, nowMs);
}

export function computePriorityTier(group: RouteGroup): 1 | 2 | 3 | 4 {
  if (!group.isEligibleForApi) return 4;
  if (
    group.modePlan.decisionCategory === 'EXPLICIT' &&
    !group.modePlan.isMultimodal &&
    !group.geoResolution.isProxy
  ) {
    return 1;
  }
  if (group.modePlan.decisionCategory === 'EXPLICIT' && !group.modePlan.isMultimodal) {
    return 2;
  }
  return 3;
}

/**
 * Initializes or reconciles RouteJobRecords for the current RouteGroups.
 * NEVER resets completed valid jobs, valid segments, or valid cached results!
 * Dry-Run results (`SIMULASI_BUKAN_HASIL_VALID`) are NOT treated as completed valid cache
 * so switching to LIVE mode automatically computes them cleanly.
 */
export function initializeJobsForGroups(params: {
  datasetFingerprint: string;
  routeGroups: RouteGroup[];
  existingJobs: Record<string, RouteJobRecord>;
  results: Record<string, RouteGroupResult>;
  seedCache?: SeedRouteCacheStore | null;
  destination?: CanonicalPlace;
}): Record<string, RouteJobRecord> {
  const now = new Date().toISOString();
  const nextJobs: Record<string, RouteJobRecord> = {};

  for (const group of params.routeGroups) {
    const existing = params.existingJobs[group.routeGroupId];
    const cached = params.results[group.routeFingerprint];
    const hasFreshIdbCache = isReusableValidCacheResult(cached);
    const idempotencyKey = `${params.datasetFingerprint}::${group.routeFingerprint}`;

    if (!group.isEligibleForApi) {
      nextJobs[group.routeGroupId] = {
        jobId: existing?.jobId || `job_${group.routeGroupId}`,
        idempotencyKey,
        datasetFingerprint: params.datasetFingerprint,
        routeGroupId: group.routeGroupId,
        routeFingerprint: group.routeFingerprint,
        status: group.geoResolution.isBlockedPlaceholder ? 'SKIPPED' : 'NEEDS_REVIEW',
        checkpointStage: 'NEEDS_REVIEW',
        priorityTier: 4,
        attemptCount: existing?.attemptCount || 0,
        lastErrorCategory: null,
        lastErrorMessage: group.ineligibleReason,
        completedSegmentIndices: [],
        updatedAt: now,
      };
      continue;
    }

    if (
      existing &&
      existing.routeFingerprint === group.routeFingerprint &&
      (existing.status === 'COMPLETED' || existing.status === 'COMPLETED_FROM_CACHE') &&
      hasFreshIdbCache
    ) {
      nextJobs[group.routeGroupId] = {
        ...existing,
        idempotencyKey,
        checkpointStage: existing.checkpointStage || 'COMPLETED',
      };
      continue;
    }

    if (hasFreshIdbCache) {
      nextJobs[group.routeGroupId] = {
        jobId: existing?.jobId || `job_${group.routeGroupId}`,
        idempotencyKey,
        datasetFingerprint: params.datasetFingerprint,
        routeGroupId: group.routeGroupId,
        routeFingerprint: group.routeFingerprint,
        status: 'COMPLETED_FROM_CACHE',
        checkpointStage: 'COMPLETED',
        priorityTier: computePriorityTier(group),
        attemptCount: existing?.attemptCount || 0,
        lastErrorCategory: null,
        lastErrorMessage: null,
        completedSegmentIndices: cached.segments.map((s) => s.segmentIndex),
        updatedAt: now,
      };
      continue;
    }

    // Preserve retryable / paused / failed-final / held-review progress when fingerprint still matches
    if (
      existing &&
      existing.routeFingerprint === group.routeFingerprint &&
      (existing.status === 'FAILED_RETRYABLE' ||
        existing.status === 'FAILED_FINAL' ||
        existing.status === 'NEEDS_REVIEW' ||
        existing.status === 'PAUSED')
    ) {
      nextJobs[group.routeGroupId] = {
        ...existing,
        idempotencyKey,
      };
      continue;
    }

    nextJobs[group.routeGroupId] = {
      jobId: existing?.jobId || `job_${group.routeGroupId}`,
      idempotencyKey,
      datasetFingerprint: params.datasetFingerprint,
      routeGroupId: group.routeGroupId,
      routeFingerprint: group.routeFingerprint,
      status: 'READY',
      checkpointStage: existing?.checkpointStage === 'PLACE_RESOLVED' ? 'PLACE_RESOLVED' : 'PENDING',
      priorityTier: computePriorityTier(group),
      attemptCount: existing?.attemptCount || 0,
      lastErrorCategory: null,
      lastErrorMessage: null,
      completedSegmentIndices: existing?.completedSegmentIndices || [],
      updatedAt: now,
    };
  }

  return nextJobs;
}

/**
 * Computes a complete Preflight Summary using ZERO external API calls (MASTER COMMAND §3).
 * Inspects Layer 1 (Seed Cache JSON), Layer 2 (IndexedDB Cache), and Layer 3 (Place Cache)
 * so the user sees exact cache savings and remaining API requests before pressing LIVE!
 */
export function buildPreflightSummary(
  snapshot: PersistedWorkspaceSnapshot,
  seedCache?: SeedRouteCacheStore | null
): PreflightSummary {
  const {rows, routeGroups, results, placeResolutions, historicalReferences} = snapshot;
  const datasetFingerprint = snapshot.metadata?.datasetFingerprint || 'empty';
  const destination = snapshot.settings.destination;

  let explicitModeGroups = 0;
  let inferredModeGroups = 0;
  let ambiguousModeGroups = 0;
  let exactOrSpecificOriginGroups = 0;
  let proxyOriginGroups = 0;
  let unresolvedOriginGroups = 0;
  let reviewOrSkippedGroups = 0;
  let seedCacheEligibleGroups = 0;
  let indexedDbCacheEligibleGroups = 0;
  let historicalReferenceOnlyGroups = 0;
  let apiJobsNeeded = 0;
  let matrixCompatibleGroups = 0;
  let matrixDisqualifiedGroups = 0;
  let estimatedRouteRequests = 0;
  let processableRows = 0;

  const uniqueOriginQueriesNeedingLookup = new Set<string>();

  for (const group of routeGroups) {
    if (group.modePlan.decisionCategory === 'EXPLICIT') explicitModeGroups++;
    else if (group.modePlan.decisionCategory === 'INFERRED') inferredModeGroups++;
    else ambiguousModeGroups++;

    if (
      group.geoResolution.precisionClass === 'EXACT_ADDRESS' ||
      group.geoResolution.precisionClass === 'PLACE_SPECIFIC'
    ) {
      exactOrSpecificOriginGroups++;
    } else if (
      group.geoResolution.precisionClass === 'SUBDISTRICT_PROXY' ||
      group.geoResolution.precisionClass === 'CITY_PROXY'
    ) {
      proxyOriginGroups++;
    } else {
      unresolvedOriginGroups++;
    }

    if (!group.isEligibleForApi) {
      reviewOrSkippedGroups++;
      matrixDisqualifiedGroups++;
      continue;
    }

    processableRows += group.respondentCount;

    if (group.matrixEligible) matrixCompatibleGroups++;
    else matrixDisqualifiedGroups++;

    // Layer 1: Seed JSON Cache check (0 API calls)
    const seedMatch = seedCache?.lookupRouteForGroup({group, destination});
    if (seedMatch?.hit && seedMatch.routeResult && isOfficialValidStatus(seedMatch.routeResult.status)) {
      seedCacheEligibleGroups++;
      continue;
    }

    // Layer 2: IndexedDB Valid Cache check (0 API calls; strictly excludes DRY_RUN_MOCK!)
    const cached = results[group.routeFingerprint];
    if (isReusableValidCacheResult(cached)) {
      indexedDbCacheEligibleGroups++;
      continue;
    }

    if (historicalReferences[group.routeFingerprint] || seedMatch?.expiredAsHistoricalOnly) {
      historicalReferenceOnlyGroups++;
    }

    apiJobsNeeded++;
    const segCount = Math.max(1, group.modePlan.segments.length);
    estimatedRouteRequests += segCount;

    // Layer 3: Place Cache check (IndexedDB real places OR Seed Place Cache)
    const placeFp = buildPlaceQueryFingerprint(group.geoResolution.normalizedQuery);
    const cachedPlace = placeResolutions[placeFp];
    const hasFreshRealPlace =
      Boolean(cachedPlace) &&
      cachedPlace.source !== 'DRY_RUN_MOCK' &&
      isCacheEntryFresh(cachedPlace.expiresAt);
    const hasSeedPlace = Boolean(seedMatch?.place || seedCache?.lookupPlaceForGroup(group).place);

    if (!hasFreshRealPlace && !hasSeedPlace) {
      uniqueOriginQueriesNeedingLookup.add(placeFp);
    }
  }

  const cacheEligibleGroups = seedCacheEligibleGroups + indexedDbCacheEligibleGroups;
  const originLookupsNeeded = uniqueOriginQueriesNeedingLookup.size;
  const estimatedPhysicalRequests = originLookupsNeeded + estimatedRouteRequests;
  const estimatedBillableElements = estimatedPhysicalRequests;

  return {
    datasetFingerprint,
    generatedAt: new Date().toISOString(),
    totalRows: rows.length,
    processableRows,
    uniqueRouteGroups: routeGroups.length,
    duplicateRowsSaved: Math.max(0, rows.length - routeGroups.length),
    explicitModeGroups,
    inferredModeGroups,
    ambiguousModeGroups,
    exactOrSpecificOriginGroups,
    proxyOriginGroups,
    unresolvedOriginGroups,
    reviewOrSkippedGroups,
    cacheEligibleGroups,
    seedCacheEligibleGroups,
    indexedDbCacheEligibleGroups,
    historicalReferenceOnlyGroups,
    apiJobsNeeded,
    originLookupsNeeded,
    estimatedPhysicalRequests,
    estimatedBillableElements,
    matrixCompatibleGroups,
    matrixDisqualifiedGroups,
    externalRequestsSent: 0,
    estimationDisclaimer:
      'Estimasi dihitung sebelum permintaan API pertama (0 API call terpakai). Urutan wajib Cache-First: Layer 1 Seed JSON -> Layer 2 IndexedDB -> Layer 3 Place Cache -> Layer 4 Google Maps Live API.',
  };
}

/**
 * Switches the active API slot / Google Cloud project scope WITHOUT deleting
 * completed results, valid segments, or altering route fingerprints (MASTER COMMAND §1, §4).
 * Only re-enables jobs that failed/paused retryably so resume continues cleanly from checkpoint!
 */
export function switchProviderConnection(
  snapshot: PersistedWorkspaceSnapshot,
  target?:
    | string
    | {
        slotId: ApiSlotId;
        slotAlias: string;
        projectLabel: string;
        reason?: string;
      }
): {
  snapshot: PersistedWorkspaceSnapshot;
  reenabledJobCount: number;
  preservedCompletedCount: number;
  switchRecord: SlotSwitchAuditRecord;
} {
  const next = structuredClone(snapshot);
  const fromSlotId = next.settings.activeSlotId || 'SLOT_01';
  const fromSlotAlias = next.settings.providerProjectScopeLabel || fromSlotId;

  next.settings.providerConnectionVersion += 1;

  let toSlotId: ApiSlotId = fromSlotId;
  let toSlotAlias = fromSlotAlias;
  let toProjectLabel = next.settings.providerProjectScopeLabel;
  let reason = 'Perpindahan manual slot / project koneksi oleh pengguna.';

  if (typeof target === 'string' && target.trim()) {
    toSlotAlias = target.trim();
    toProjectLabel = target.trim();
    next.settings.providerProjectScopeLabel = target.trim();
  } else if (target && typeof target === 'object') {
    toSlotId = target.slotId;
    toSlotAlias = target.slotAlias;
    toProjectLabel = target.projectLabel;
    reason = target.reason || reason;
    next.settings.activeSlotId = target.slotId;
    next.settings.providerProjectScopeLabel = target.projectLabel || target.slotAlias;
  }

  const now = new Date().toISOString();
  let reenabledJobCount = 0;
  let preservedCompletedCount = 0;

  for (const job of Object.values(next.jobs)) {
    if (job.status === 'COMPLETED' || job.status === 'COMPLETED_FROM_CACHE') {
      preservedCompletedCount++;
      continue;
    }
    if (job.status === 'FAILED_RETRYABLE' || job.status === 'PAUSED') {
      job.status = 'READY';
      job.lastErrorCategory = null;
      job.lastErrorMessage = null;
      job.updatedAt = now;
      reenabledJobCount++;
    }
  }

  const switchRecord: SlotSwitchAuditRecord = {
    id: `sw_${Date.now()}`,
    timestamp: now,
    fromSlotId,
    fromSlotAlias,
    toSlotId,
    toSlotAlias,
    toProjectLabel,
    reason,
    resumedJobCount: reenabledJobCount,
    preservedCompletedCount,
  };

  if (next.checkpoint) {
    next.checkpoint.batchState = 'IDLE';
    next.checkpoint.pauseReason = null;
    next.checkpoint.activeSlotId = toSlotId;
    next.checkpoint.activeSlotAlias = toSlotAlias;
    next.checkpoint.providerProjectScopeId = `${toProjectLabel}#v${next.settings.providerConnectionVersion}`;
    next.checkpoint.updatedAt = now;
  }

  next.slotSwitchLogs = [...(next.slotSwitchLogs || []).slice(-199), switchRecord];
  next.auditEvents = [
    ...next.auditEvents.slice(-499),
    {
      id: `evt_${Date.now()}_conn`,
      timestamp: now,
      datasetFingerprint: next.metadata?.datasetFingerprint || 'none',
      jobId: null,
      routeGroupId: null,
      action: 'SLOT_SWITCH',
      result: 'OK',
      errorCategory: null,
      retryCount: 0,
      source: 'SYSTEM',
      message: `Slot aktif dipindahkan dari ${fromSlotId} ke ${toSlotId} (${toSlotAlias} / ${toProjectLabel}). ${preservedCompletedCount} hasil selesai dipertahankan; ${reenabledJobCount} job tertunda siap dilanjutkan.`,
    },
  ];

  return {
    snapshot: next,
    reenabledJobCount,
    preservedCompletedCount,
    switchRecord,
  };
}

// ============================================================================
// OPTIONAL LEGACY CACHE JSON VALIDATOR & IMPORTER (MASTER COMMAND §3)
// ============================================================================

const PII_FIELD_NAMES = ['nama', 'name', 'email', 'hp', 'phone', 'wa', 'whatsapp', 'nim', 'nik', 'rawCells'];

function countAndStripPiiFields(obj: Record<string, unknown>): number {
  let stripped = 0;
  for (const k of Object.keys(obj)) {
    if (PII_FIELD_NAMES.some((p) => k.toLowerCase().includes(p.toLowerCase()))) {
      delete obj[k];
      stripped++;
    }
  }
  return stripped;
}

export function validateAndImportLegacyCacheJson(params: {
  fileName: string;
  jsonText: string;
  currentSettings: NonSecretAppSettings;
}): {
  report: LegacyCacheImportReport;
  eligibleResults: Record<string, RouteGroupResult>;
  eligiblePlaces: Record<string, CanonicalPlace>;
  historicalReferences: Record<string, {rawKey: string; distanceMeters: number | null; sourceFile: string; note: string}>;
} {
  let parsed: unknown;
  try {
    parsed = JSON.parse(params.jsonText);
  } catch {
    throw new Error('File JSON tidak valid dan tidak dapat dibaca.');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Struktur JSON cache/backup tidak dikenali.');
  }

  const root = parsed as Record<string, unknown>;
  const detectedSchemaVersion = String(
    root.schemaVersion || root.version || root.exportVersion || 'legacy-unknown'
  );

  const nowMs = Date.now();
  const maxTtlMs = DEFAULT_CACHE_TTL_DAYS * 24 * 60 * 60 * 1000;
  const validations: LegacyCacheEntryValidation[] = [];
  const eligibleResults: Record<string, RouteGroupResult> = {};
  const eligiblePlaces: Record<string, CanonicalPlace> = {};
  const historicalReferences: Record<
    string,
    {rawKey: string; distanceMeters: number | null; sourceFile: string; note: string}
  > = {};

  let eligibleReuseCount = 0;
  let historicalOnlyCount = 0;
  let expiredCount = 0;
  let mismatchedCount = 0;
  let rejectedCount = 0;
  let piiStrippedCount = 0;

  const routeContainer =
    (root.results && typeof root.results === 'object' ? (root.results as Record<string, unknown>) : null) ||
    (root.routeCache && typeof root.routeCache === 'object' ? (root.routeCache as Record<string, unknown>) : null) ||
    (root.routes && typeof root.routes === 'object' ? (root.routes as Record<string, unknown>) : null) ||
    {};

  for (const [legacyKey, rawVal] of Object.entries(routeContainer)) {
    if (!rawVal || typeof rawVal !== 'object') {
      rejectedCount++;
      validations.push({
        legacyKey,
        entryType: 'ROUTE',
        disposition: 'REJECTED',
        reason: 'Entri rute rusak atau bukan objek.',
      });
      continue;
    }

    const entry = {...(rawVal as Record<string, unknown>)};
    piiStrippedCount += countAndStripPiiFields(entry);

    // Reject if raw secret leaked inside entry
    if (JSON.stringify(entry).includes('AIza')) {
      rejectedCount++;
      validations.push({
        legacyKey,
        entryType: 'ROUTE',
        disposition: 'REJECTED',
        reason: 'Ditolak karena mengandung pola kunci API sensitif.',
      });
      continue;
    }

    // STRICT (§3 & §8): Reject ANY dry-run / mock / simulated entry!
    const rawSource = String(entry.source || '').toUpperCase();
    const rawStatus = String(entry.status || '').toUpperCase();
    if (
      rawSource.includes('MOCK') ||
      rawSource.includes('DRY_RUN') ||
      rawStatus === 'SIMULASI_BUKAN_HASIL_VALID' ||
      /mock|synthetic/i.test(legacyKey)
    ) {
      rejectedCount++;
      validations.push({
        legacyKey,
        entryType: 'ROUTE',
        disposition: 'REJECTED',
        reason: 'Ditolak karena berasal dari simulasi Dry-Run/mock — dilarang masuk cache hasil valid.',
      });
      continue;
    }

    const distMeters =
      typeof entry.totalDistanceMeters === 'number'
        ? entry.totalDistanceMeters
        : typeof entry.distanceMeters === 'number'
          ? entry.distanceMeters
          : null;

    const calculatedAt =
      typeof entry.calculatedAt === 'string'
        ? entry.calculatedAt
        : typeof entry.timestamp === 'string'
          ? entry.timestamp
          : null;
    const expiresAt =
      typeof entry.expiresAt === 'string'
        ? entry.expiresAt
        : calculatedAt
          ? computeCacheExpiryIso(calculatedAt, DEFAULT_CACHE_TTL_DAYS)
          : null;

    if (!distMeters || !Number.isFinite(distMeters) || distMeters <= 0) {
      rejectedCount++;
      validations.push({
        legacyKey,
        entryType: 'ROUTE',
        disposition: 'REJECTED',
        reason: 'Tidak memiliki jarak jaringan valid.',
      });
      continue;
    }

    if (!expiresAt || !isCacheEntryFresh(expiresAt, nowMs) || (calculatedAt && nowMs - Date.parse(calculatedAt) > maxTtlMs)) {
      expiredCount++;
      historicalReferences[legacyKey] = {
        rawKey: legacyKey,
        distanceMeters: distMeters,
        sourceFile: params.fileName,
        note: 'Entri cache melewati batas 30 hari kepatuhan; hanya disimpan sebagai referensi historis.',
      };
      validations.push({
        legacyKey,
        entryType: 'ROUTE',
        disposition: 'EXPIRED',
        reason: `Melewati batas masa simpan ${DEFAULT_CACHE_TTL_DAYS} hari; tidak dipakai ulang sebagai hasil aktif.`,
      });
      continue;
    }

    const entryPolicy = typeof entry.policyVersion === 'string' ? entry.policyVersion : '';
    const entryAlgo = typeof entry.algorithmVersion === 'string' ? entry.algorithmVersion : '';
    const entryDest = entry.destination as {placeId?: string} | undefined;
    const destMatches =
      Boolean(entryDest?.placeId) &&
      entryDest?.placeId === params.currentSettings.destination.placeId;
    const policyMatches =
      entryPolicy === POLICY_VERSION && entryAlgo === ALGORITHM_VERSION;

    const entryDepKey = typeof entry.departureProfileKey === 'string' ? entry.departureProfileKey : '';
    const currentDepKey = buildDepartureProfileKey(params.currentSettings.departureProfile);
    const depMatches = !entryDepKey || entryDepKey === currentDepKey;

    if (!destMatches || !depMatches) {
      mismatchedCount++;
      historicalReferences[legacyKey] = {
        rawKey: legacyKey,
        distanceMeters: distMeters,
        sourceFile: params.fileName,
        note: 'Destinasi atau profil keberangkatan berbeda dari konfigurasi aktif; hanya referensi historis.',
      };
      validations.push({
        legacyKey,
        entryType: 'ROUTE',
        disposition: 'MISMATCHED',
        reason: 'Destinasi atau parameter keberangkatan tidak cocok dengan sesi aktif.',
      });
      continue;
    }

    if (!policyMatches || typeof entry.routeFingerprint !== 'string') {
      historicalOnlyCount++;
      historicalReferences[legacyKey] = {
        rawKey: legacyKey,
        distanceMeters: distMeters,
        sourceFile: params.fileName,
        note: `Berasal dari skema/kebijakan lama (${entryPolicy || 'legacy'}); tidak diklaim otomatis sebagai cache aktif.`,
      };
      validations.push({
        legacyKey,
        entryType: 'ROUTE',
        disposition: 'HISTORICAL_ONLY',
        reason:
          'Metodologi / policyVersion / fingerprint lama tidak identik dengan versi aktif; ditandai HISTORICAL_ONLY.',
      });
      continue;
    }

    const typedResult = entry as unknown as RouteGroupResult;
    eligibleResults[typedResult.routeFingerprint] = {
      ...typedResult,
      status: typedResult.resolvedOrigin?.precision === 'SUBDISTRICT_PROXY' ||
        typedResult.resolvedOrigin?.precision === 'CITY_PROXY'
        ? 'BERHASIL_DENGAN_PROKSI'
        : 'BERHASIL_DARI_CACHE',
      source: 'CACHE_GOOGLE_MAPS',
      cacheLayerHit: 'LAYER_2_INDEXEDDB',
    };
    eligibleReuseCount++;
    validations.push({
      legacyKey: typedResult.routeFingerprint,
      entryType: 'ROUTE',
      disposition: 'ELIGIBLE_REUSE',
      reason: 'Fingerprint, destinasi, kebijakan, dan masa berlaku <=30 hari cocok — siap dipakai ulang.',
    });
  }

  const placeContainer =
    (root.placeResolutions && typeof root.placeResolutions === 'object'
      ? (root.placeResolutions as Record<string, unknown>)
      : null) ||
    (root.placeCache && typeof root.placeCache === 'object'
      ? (root.placeCache as Record<string, unknown>)
      : null) ||
    {};

  for (const [pKey, pVal] of Object.entries(placeContainer)) {
    if (!pVal || typeof pVal !== 'object') {
      rejectedCount++;
      continue;
    }
    const pObj = {...(pVal as Record<string, unknown>)};
    piiStrippedCount += countAndStripPiiFields(pObj);

    if (String(pObj.source || '').toUpperCase().includes('MOCK')) {
      rejectedCount++;
      validations.push({
        legacyKey: pKey,
        entryType: 'PLACE',
        disposition: 'REJECTED',
        reason: 'Lokasi berasal dari Dry-Run/mock — tidak boleh masuk cache valid.',
      });
      continue;
    }

    const lat = typeof pObj.lat === 'number' ? pObj.lat : null;
    const lng = typeof pObj.lng === 'number' ? pObj.lng : null;
    const exp = typeof pObj.expiresAt === 'string' ? pObj.expiresAt : null;

    if (lat === null || lng === null) {
      rejectedCount++;
      validations.push({
        legacyKey: pKey,
        entryType: 'PLACE',
        disposition: 'REJECTED',
        reason: 'Koordinat lokasi tidak valid.',
      });
      continue;
    }

    if (!exp || !isCacheEntryFresh(exp, nowMs)) {
      expiredCount++;
      validations.push({
        legacyKey: pKey,
        entryType: 'PLACE',
        disposition: 'EXPIRED',
        reason: 'Koordinat lokasi telah melewati batas simpan 30 hari.',
      });
      continue;
    }

    eligiblePlaces[pKey] = pObj as unknown as CanonicalPlace;
    eligibleReuseCount++;
    validations.push({
      legacyKey: pKey,
      entryType: 'PLACE',
      disposition: 'ELIGIBLE_REUSE',
      reason: 'Resolusi lokasi valid dan masih dalam masa berlaku 30 hari.',
    });
  }

  const totalEntries =
    eligibleReuseCount + historicalOnlyCount + expiredCount + mismatchedCount + rejectedCount;

  const report: LegacyCacheImportReport = {
    importId: `leg_${Date.now()}`,
    fileName: params.fileName,
    importedAt: new Date().toISOString(),
    detectedSchemaVersion,
    totalEntries,
    eligibleReuseCount,
    historicalOnlyCount,
    expiredCount,
    mismatchedCount,
    rejectedCount,
    piiStrippedCount,
    sampleValidations: validations.slice(0, 30),
    summaryNote: `Diperiksa ${totalEntries} entri dari ${params.fileName}: ${eligibleReuseCount} layak pakai ulang (ELIGIBLE_REUSE), ${historicalOnlyCount} referensi historis saja (HISTORICAL_ONLY), ${expiredCount} kedaluwarsa, ${mismatchedCount} tidak cocok parameter, ${rejectedCount} ditolak. Dataset master aktif tidak diubah.`,
  };

  return {
    report,
    eligibleResults,
    eligiblePlaces,
    historicalReferences,
  };
}

// ============================================================================
// BATCH JOB RUNNER (4-LAYER CACHE-FIRST, GRANULAR CHECKPOINT, HONEST DRY-RUN)
// ============================================================================

export interface BatchRunnerCallbacks {
  onSnapshotUpdate?: (snapshot: PersistedWorkspaceSnapshot) => void;
  onStorageWarning?: (warning: string) => void;
}

export interface BatchRunnerOptions {
  baseBackoffMs?: number;
  maxRetries?: number;
  resultSourceMode?: 'GOOGLE_MAPS_LIVE' | 'API' | 'DRY_RUN_MOCK';
}

export class BatchJobRunner {
  private paused = false;
  private cancelled = false;
  private running = false;
  private pauseReason: string | null = null;
  private readonly baseBackoffMs: number;
  private readonly maxRetries: number;
  private readonly resultSourceMode: 'GOOGLE_MAPS_LIVE' | 'API' | 'DRY_RUN_MOCK';

  constructor(options: BatchRunnerOptions = {}) {
    this.baseBackoffMs = options.baseBackoffMs ?? 600;
    this.maxRetries = options.maxRetries ?? 2;
    this.resultSourceMode = options.resultSourceMode ?? 'GOOGLE_MAPS_LIVE';
  }

  public isRunning(): boolean {
    return this.running;
  }

  public requestPause(reason = 'Dijeda oleh pengguna.'): void {
    this.paused = true;
    this.pauseReason = reason;
  }

  public requestCancel(): void {
    this.cancelled = true;
    this.paused = false;
    this.pauseReason = 'Dibatalkan oleh pengguna.';
  }

  private buildCheckpoint(
    snapshot: PersistedWorkspaceSnapshot,
    batchState: WorkspaceCheckpoint['batchState'],
    placesAdded: number,
    routesAdded: number,
    billableAdded: number
  ): WorkspaceCheckpoint {
    const jobs = Object.values(snapshot.jobs);
    const results = Object.values(snapshot.results);
    const prevPhys = snapshot.checkpoint?.physicalRequestsUsedInScope || 0;
    const prevPlaces = snapshot.checkpoint?.physicalPlacesRequestsUsed || 0;
    const prevRoutes = snapshot.checkpoint?.physicalRoutesRequestsUsed || 0;
    const prevBill = snapshot.checkpoint?.billableElementsUsedInScope || 0;

    return {
      datasetFingerprint: snapshot.metadata?.datasetFingerprint || 'none',
      updatedAt: new Date().toISOString(),
      batchState,
      pauseReason: this.pauseReason,
      completedJobs: jobs.filter((j) => j.status === 'COMPLETED').length,
      cacheHitJobs: jobs.filter((j) => j.status === 'COMPLETED_FROM_CACHE').length,
      seedCacheHitJobs: results.filter((r) => r.cacheLayerHit === 'LAYER_1_SEED_JSON').length,
      dryRunSimulatedJobs: results.filter((r) => r.status === 'SIMULASI_BUKAN_HASIL_VALID').length,
      reviewJobs: jobs.filter((j) => j.status === 'NEEDS_REVIEW').length,
      skippedJobs: jobs.filter((j) => j.status === 'SKIPPED').length,
      failedJobs: jobs.filter(
        (j) => j.status === 'FAILED_RETRYABLE' || j.status === 'FAILED_FINAL'
      ).length,
      pendingJobs: jobs.filter(
        (j) =>
          j.status === 'PENDING' ||
          j.status === 'READY' ||
          j.status === 'PLACE_RESOLVED' ||
          j.status === 'ROUTE_REQUESTED' ||
          j.status === 'SEGMENT_COMPLETED' ||
          j.status === 'ROUTE_VALIDATED' ||
          j.status === 'RUNNING' ||
          j.status === 'PAUSED'
      ).length,
      physicalRequestsUsedInScope: prevPhys + placesAdded + routesAdded,
      physicalPlacesRequestsUsed: prevPlaces + placesAdded,
      physicalRoutesRequestsUsed: prevRoutes + routesAdded,
      billableElementsUsedInScope: prevBill + billableAdded,
      providerProjectScopeId: `${snapshot.settings.providerProjectScopeLabel}#v${snapshot.settings.providerConnectionVersion}`,
      activeSlotId: snapshot.settings.activeSlotId || 'SLOT_01',
      activeSlotAlias: snapshot.settings.providerProjectScopeLabel,
    };
  }

  public async run(params: {
    snapshot: PersistedWorkspaceSnapshot;
    gateway: RouteProviderGateway;
    repository: WorkspaceRepository;
    seedCache?: SeedRouteCacheStore | null;
    callbacks?: BatchRunnerCallbacks;
  }): Promise<PersistedWorkspaceSnapshot> {
    if (this.running) return params.snapshot;
    this.running = true;
    this.paused = false;
    this.cancelled = false;
    this.pauseReason = null;

    const snapshot = params.snapshot;
    const {gateway, repository, seedCache, callbacks} = params;
    const isDryRun = gateway.mode === 'MOCK' || this.resultSourceMode === 'DRY_RUN_MOCK';
    const resultSource: ResultSourceType = isDryRun ? 'DRY_RUN_MOCK' : 'GOOGLE_MAPS_LIVE';

    snapshot.jobs = initializeJobsForGroups({
      datasetFingerprint: snapshot.metadata?.datasetFingerprint || 'none',
      routeGroups: snapshot.routeGroups,
      existingJobs: snapshot.jobs,
      results: snapshot.results,
      seedCache,
      destination: snapshot.settings.destination,
    });

    const groupById = new Map<string, RouteGroup>();
    for (const g of snapshot.routeGroups) {
      groupById.set(g.routeGroupId, g);
    }

    const queue = Object.values(snapshot.jobs)
      .filter(
        (j) =>
          j.status === 'READY' ||
          j.status === 'FAILED_RETRYABLE' ||
          j.status === 'PAUSED' ||
          j.status === 'PLACE_RESOLVED' ||
          j.status === 'SEGMENT_COMPLETED'
      )
      .sort((a, b) => {
        if (a.priorityTier !== b.priorityTier) return a.priorityTier - b.priorityTier;
        return a.routeGroupId.localeCompare(b.routeGroupId);
      });

    snapshot.checkpoint = this.buildCheckpoint(snapshot, 'RUNNING', 0, 0, 0);
    await repository.saveWorkspaceSnapshot(snapshot);
    callbacks?.onSnapshotUpdate?.({...snapshot});

    const concurrency = Math.max(1, Math.min(4, snapshot.settings.maxConcurrency || 2));
    let cursor = 0;

    const processOneJob = async (job: RouteJobRecord): Promise<void> => {
      if (this.paused || this.cancelled) return;
      const group = groupById.get(job.routeGroupId);
      if (!group) return;

      const activeSlotId = snapshot.settings.activeSlotId || 'SLOT_01';
      const activeSlotAlias = snapshot.settings.providerProjectScopeLabel || activeSlotId;

      // ======================================================================
      // LAYER 1: DATABASE SEED CACHE (route-cache-seed.json) — 0 API CALLS!
      // ======================================================================
      if (seedCache) {
        const seedHit = seedCache.lookupRouteForGroup({
          group,
          destination: snapshot.settings.destination,
        });
        if (seedHit.hit && seedHit.routeResult) {
          const nowIso = new Date().toISOString();
          const isValidHit = isOfficialValidStatus(seedHit.routeResult.status);
          job.status = isValidHit ? 'COMPLETED_FROM_CACHE' : 'NEEDS_REVIEW';
          job.checkpointStage = isValidHit ? 'COMPLETED' : 'NEEDS_REVIEW';
          job.completedSegmentIndices = seedHit.routeResult.segments.map((s) => s.segmentIndex);
          job.lastErrorCategory = null;
          job.lastErrorMessage = isValidHit ? null : seedHit.routeResult.humanReason;
          job.updatedAt = nowIso;

          const logRow: PhysicalApiLogRecord = {
            id: `plog_${Date.now()}_${group.routeGroupId}_seed`,
            correlationId: `seed_${group.routeGroupId}`,
            timestamp: nowIso,
            routeGroupId: group.routeGroupId,
            segmentId: 'SEG-1',
            slotId: activeSlotId,
            slotAlias: activeSlotAlias,
            projectLabel: snapshot.settings.providerProjectScopeLabel,
            service: 'ROUTES_API_V2',
            operation: 'LAYER_1_SEED_CACHE_HIT',
            cacheOutcome: 'HIT_SEED',
            retryCount: 0,
            durationMs: 0,
            httpStatus: null,
            providerErrorCode: null,
            actuallySentToGoogle: false,
            physicalRequestCount: 0,
            note: scrubSensitiveText(seedHit.reason),
          };

          const cp = this.buildCheckpoint(snapshot, 'RUNNING', 0, 0, 0);
          const placeFp = buildPlaceQueryFingerprint(group.geoResolution.normalizedQuery);
          const saveRes = await repository.saveJobAndResult({
            snapshot,
            job,
            result: seedHit.routeResult,
            place: seedHit.place ? {fingerprint: placeFp, place: seedHit.place} : undefined,
            checkpoint: cp,
            physicalApiLogs: [logRow],
            auditEvent: {
              id: `evt_${Date.now()}_${group.routeGroupId}_seed`,
              timestamp: nowIso,
              datasetFingerprint: snapshot.metadata?.datasetFingerprint || 'none',
              jobId: job.jobId,
              routeGroupId: group.routeGroupId,
              action: 'CACHE_HIT_LAYER_1_SEED',
              result: seedHit.routeResult.status,
              errorCategory: null,
              retryCount: 0,
              source: 'CACHE_GOOGLE_MAPS',
              message: scrubSensitiveText(
                `${group.routeGroupId} (${group.respondentCount} responden): ${seedHit.routeResult.status} dari Layer 1 Seed Cache (0 API call).`
              ),
            },
          });
          if (!saveRes.ok && saveRes.warning) callbacks?.onStorageWarning?.(saveRes.warning);
          callbacks?.onSnapshotUpdate?.({...snapshot});
          return;
        }
      }

      // ======================================================================
      // LAYER 2: INDEXEDDB VALID CACHE (strictly excludes DRY_RUN_MOCK!)
      // ======================================================================
      const existingResult = snapshot.results[group.routeFingerprint];
      if (isReusableValidCacheResult(existingResult)) {
        const nowIso = new Date().toISOString();
        job.status = 'COMPLETED_FROM_CACHE';
        job.checkpointStage = 'COMPLETED';
        job.updatedAt = nowIso;
        const logRow: PhysicalApiLogRecord = {
          id: `plog_${Date.now()}_${group.routeGroupId}_idb`,
          correlationId: `idb_${group.routeGroupId}`,
          timestamp: nowIso,
          routeGroupId: group.routeGroupId,
          segmentId: null,
          slotId: activeSlotId,
          slotAlias: activeSlotAlias,
          projectLabel: snapshot.settings.providerProjectScopeLabel,
          service: 'ROUTES_API_V2',
          operation: 'LAYER_2_INDEXEDDB_CACHE_HIT',
          cacheOutcome: 'HIT_IDB',
          retryCount: 0,
          durationMs: 0,
          httpStatus: null,
          providerErrorCode: null,
          actuallySentToGoogle: false,
          physicalRequestCount: 0,
          note: `Cache Hit Layer 2 IndexedDB untuk ${group.routeGroupId} (0 API call).`,
        };
        const cp = this.buildCheckpoint(snapshot, 'RUNNING', 0, 0, 0);
        const saveRes = await repository.saveJobAndResult({
          snapshot,
          job,
          checkpoint: cp,
          physicalApiLogs: [logRow],
        });
        if (!saveRes.ok && saveRes.warning) callbacks?.onStorageWarning?.(saveRes.warning);
        callbacks?.onSnapshotUpdate?.({...snapshot});
        return;
      }

      job.status = 'RUNNING';
      job.updatedAt = new Date().toISOString();
      callbacks?.onSnapshotUpdate?.({...snapshot});

      let attempt = 0;
      while (attempt <= this.maxRetries) {
        if (this.paused || this.cancelled) {
          job.status = 'PAUSED';
          job.updatedAt = new Date().toISOString();
          return;
        }

        attempt++;
        job.attemptCount += 1;

        try {
          let physicalPlacesUsed = 0;
          let physicalRoutesUsed = 0;
          let billableUsed = 0;
          const jobLogs: PhysicalApiLogRecord[] = [];
          const startedAt = Date.now();

          // ==================================================================
          // LAYER 3: VERIFIED PLACE CACHE (IndexedDB real places OR Seed Place Cache)
          // ==================================================================
          const placeFp = buildPlaceQueryFingerprint(group.geoResolution.normalizedQuery);
          let originPlace: CanonicalPlace | undefined = snapshot.placeResolutions[placeFp];
          let newlyResolvedPlace: {fingerprint: string; place: CanonicalPlace} | undefined;

          // NEVER reuse DRY_RUN_MOCK place coordinates during a LIVE run!
          const cachedPlaceUsable =
            Boolean(originPlace) &&
            isCacheEntryFresh(originPlace?.expiresAt) &&
            (isDryRun || originPlace?.source !== 'DRY_RUN_MOCK');

          if (!cachedPlaceUsable) {
            originPlace = undefined;
            const seedPlaceHit = seedCache?.lookupPlaceForGroup(group);
            if (seedPlaceHit?.place) {
              originPlace = seedPlaceHit.place;
              newlyResolvedPlace = {fingerprint: placeFp, place: originPlace};
              jobLogs.push({
                id: `plog_${Date.now()}_${group.routeGroupId}_place_seed`,
                correlationId: `plc_${group.routeGroupId}`,
                timestamp: new Date().toISOString(),
                routeGroupId: group.routeGroupId,
                segmentId: null,
                slotId: activeSlotId,
                slotAlias: activeSlotAlias,
                projectLabel: snapshot.settings.providerProjectScopeLabel,
                service: 'PLACES_API_NEW',
                operation: 'LAYER_3_PLACE_CACHE_HIT',
                cacheOutcome: 'HIT_PLACE',
                retryCount: 0,
                durationMs: 0,
                httpStatus: null,
                providerErrorCode: null,
                actuallySentToGoogle: false,
                physicalRequestCount: 0,
                note: scrubSensitiveText(seedPlaceHit.reason),
              });
            }
          }

          if (!originPlace) {
            const pStart = Date.now();
            const resolved = await gateway.resolvePlace({
              query: group.geoResolution.normalizedQuery,
              expectedPrecision: group.geoResolution.precisionClass,
            });
            originPlace = resolved.place;
            const sentPlace = !isDryRun && resolved.physicalRequests > 0;
            if (sentPlace) {
              physicalPlacesUsed += resolved.physicalRequests;
              billableUsed += resolved.physicalRequests;
            }
            // Only persist real Google Places resolutions into placeResolutions cache (never pollute with DRY_RUN_MOCK!)
            if (!isDryRun && originPlace.source !== 'DRY_RUN_MOCK') {
              newlyResolvedPlace = {fingerprint: placeFp, place: originPlace};
            }
            jobLogs.push({
              id: `plog_${Date.now()}_${group.routeGroupId}_place`,
              correlationId: `plc_${group.routeGroupId}_${attempt}`,
              timestamp: new Date().toISOString(),
              routeGroupId: group.routeGroupId,
              segmentId: null,
              slotId: activeSlotId,
              slotAlias: activeSlotAlias,
              projectLabel: snapshot.settings.providerProjectScopeLabel,
              service: 'PLACES_API_NEW',
              operation: isDryRun ? 'DRY_RUN_PLACE_SIM' : 'PLACES_TEXT_SEARCH',
              cacheOutcome: isDryRun ? 'DRY_RUN_INTERNAL' : 'MISS',
              retryCount: attempt - 1,
              durationMs: Date.now() - pStart,
              httpStatus: sentPlace ? 200 : null,
              providerErrorCode: null,
              actuallySentToGoogle: sentPlace,
              physicalRequestCount: sentPlace ? resolved.physicalRequests : 0,
              note: isDryRun
                ? 'Simulasi Dry-Run lokal (0 request ke Google Places API).'
                : `Resolusi Place ID ${originPlace.placeId} melalui backend proxy.`,
            });
          }

          job.checkpointStage = 'PLACE_RESOLVED';

          // ==================================================================
          // LAYER 4: COMPUTE ROUTES (Single-Mode vs Sequential Multimodal)
          // ==================================================================
          job.checkpointStage = 'ROUTE_REQUESTED';
          let segments: RouteSegmentResult[] = [];
          let candidates = [];

          if (group.modePlan.isMultimodal) {
            const prevPartial = isDryRun
              ? []
              : snapshot.results[group.routeFingerprint]?.segments || [];
            const mm = await executeMultimodalSequence({
              gateway,
              origin: originPlace,
              destination: snapshot.settings.destination,
              modePlan: group.modePlan,
              geoResolution: group.geoResolution,
              departureProfile: snapshot.settings.departureProfile,
              existingCompletedSegments: prevPartial,
              resultSource: isDryRun ? 'DRY_RUN_MOCK' : 'GOOGLE_MAPS_LIVE',
            });
            candidates = [mm.candidate];
            segments = mm.segments;
            if (!isDryRun) {
              physicalRoutesUsed += mm.physicalRequests;
              billableUsed += mm.billableElements;
            }
            job.completedSegmentIndices = segments
              .filter((s) => s.status === 'COMPLETED' && s.source !== 'DRY_RUN_MOCK')
              .map((s) => s.segmentIndex);
            job.checkpointStage = 'SEGMENT_COMPLETED';
          } else {
            const segPlan = group.modePlan.segments[0];
            if (!segPlan?.providerTravelMode) {
              throw new ProviderGatewayError({
                category: 'MODE_UNSUPPORTED',
                retryable: false,
                pauseBatchImmediately: false,
                message: 'Moda responden tidak memiliki mapping mode provider.',
              });
            }
            const routeRes = await gateway.computeRoutes({
              origin: originPlace,
              destination: snapshot.settings.destination,
              travelMode: segPlan.providerTravelMode,
              expectedCanonicalModeId: segPlan.canonicalModeId,
              departureProfile: snapshot.settings.departureProfile,
              regionHint: {
                kecamatan: group.geoResolution.kecamatan,
                kotaKabupaten: group.geoResolution.kotaKabupaten,
              },
            });
            candidates = routeRes.candidates;
            if (!isDryRun) {
              physicalRoutesUsed += routeRes.physicalRequests;
              billableUsed += routeRes.billableElements;
            }
          }

          // ==================================================================
          // APPLY POLICY: RESPONDENT-FIRST, DISTANCE-SECOND + GEODESIC GUARD
          // ==================================================================
          const selection = selectBestRouteCandidate({
            modePlan: group.modePlan,
            geoResolution: group.geoResolution,
            candidates,
            destination: snapshot.settings.destination,
            policy: snapshot.settings.policy,
            successStatusOverride: 'BERHASIL_GOOGLE_MAPS',
          });

          const nowIso = new Date().toISOString();
          const selected = selection.selected;

          if (!group.modePlan.isMultimodal && selected && group.modePlan.segments[0]) {
            const segPlan = group.modePlan.segments[0];
            const firstTransitStep = selected.observedSteps.find((s) => s.travelMode === 'TRANSIT');
            segments = [
              {
                segmentIndex: 1,
                rawModeText: segPlan.rawSegmentText,
                canonicalModeId: segPlan.canonicalModeId,
                segmentRole: segPlan.segmentRole,
                serviceCategory: segPlan.serviceCategory,
                serviceId: segPlan.serviceId,
                serviceNameObserved: firstTransitStep?.lineName || segPlan.canonicalLabel,
                agencyNameObserved: firstTransitStep?.agencyName || null,
                lineNameObserved: firstTransitStep?.lineName || firstTransitStep?.lineShortName || null,
                originLabel: originPlace.displayName,
                originPlaceId: originPlace.placeId,
                originLat: originPlace.lat,
                originLng: originPlace.lng,
                destinationLabel: snapshot.settings.destination.displayName,
                destinationPlaceId: snapshot.settings.destination.placeId,
                destinationLat: snapshot.settings.destination.lat,
                destinationLng: snapshot.settings.destination.lng,
                distanceMeters: selected.totalDistanceMeters,
                walkingAccessMeters: selected.walkingDistanceMeters,
                transitDistanceMeters: selected.transitDistanceMeters,
                durationSeconds: selected.durationSeconds,
                source: resultSource,
                serviceVerificationStatus: segPlan.requiresServiceVerification
                  ? 'VERIFIED'
                  : 'NOT_APPLICABLE',
                transferVerificationStatus: 'NOT_APPLICABLE',
                transferHubName: null,
                transferNote: null,
                status: 'COMPLETED',
                errorMessage: null,
              },
            ];
          }

          const policySucceeded = isOfficialValidStatus(selection.status);
          const candidateMeters =
            policySucceeded && selected?.totalDistanceMeters ? Math.round(selected.totalDistanceMeters) : null;

          // Geodesic diagnostic & outlier validation (MASTER COMMAND §9)
          const distanceValidation = validateNetworkDistance({
            origin: originPlace,
            destination: snapshot.settings.destination,
            networkDistanceMeters: candidateMeters,
            segments,
            isMultimodal: group.modePlan.isMultimodal,
          });
          job.checkpointStage = 'ROUTE_VALIDATED';

          let finalStatus: OutputCalculationStatus = selection.status;
          let finalReason = selection.humanReason;
          const notes: string[] = [];

          if (group.geoResolution.proxyMethodNote) notes.push(group.geoResolution.proxyMethodNote);
          if (group.modePlan.pipePolicyNote) notes.push(group.modePlan.pipePolicyNote);
          if (group.modePlan.conflictNote) notes.push(group.modePlan.conflictNote);
          for (const seg of group.modePlan.segments) {
            if (seg.networkProxyNote) notes.push(seg.networkProxyNote);
          }
          if (selection.audit.singleCandidateDisclaimer) {
            notes.push(selection.audit.singleCandidateDisclaimer);
          }

          let officialDistanceMeters: number | null = candidateMeters;
          let simulatedPreviewMeters: number | null = null;

          if (isDryRun) {
            // MASTER COMMAND §8 & §15:
            // DRY_RUN_MOCK MUST NEVER be labeled BERHASIL, MUST NEVER enter valid cache,
            // and MUST NEVER populate official distance columns!
            if (policySucceeded) {
              finalStatus = 'SIMULASI_BUKAN_HASIL_VALID';
              simulatedPreviewMeters = candidateMeters;
              officialDistanceMeters = null;
              finalReason = `SIMULASI DRY-RUN (BUKAN HASIL VALID GOOGLE MAPS — 0 API call). ${selection.humanReason}`;
              notes.unshift('SIMULASI_BUKAN_HASIL_VALID: Tidak masuk cache hasil valid dan tidak diekspor ke kolom jarak resmi.');
            } else {
              officialDistanceMeters = null;
            }
          } else if (policySucceeded) {
            if (!distanceValidation.chainValid) {
              finalStatus = 'TRANSFER_BELUM_TERVERIFIKASI';
              officialDistanceMeters = null;
              finalReason =
                distanceValidation.chainIssue ||
                'Rantai segmen multimoda tidak valid atau berputar; jarak ditahan.';
              notes.push(finalReason);
            } else if (distanceValidation.isOutlier) {
              finalStatus = 'OUTLIER_JARAK';
              officialDistanceMeters = null;
              finalReason =
                distanceValidation.outlierReason ||
                'Jarak jaringan terdeteksi sebagai outlier dibanding garis lurus geodesik dan ditahan untuk audit.';
              notes.push(finalReason);
            }
          } else {
            officialDistanceMeters = null;
          }

          const isOfficialCompleted = !isDryRun && isOfficialValidStatus(finalStatus) && officialDistanceMeters !== null;

          jobLogs.push({
            id: `plog_${Date.now()}_${group.routeGroupId}_route`,
            correlationId: `rte_${group.routeGroupId}_${attempt}`,
            timestamp: nowIso,
            routeGroupId: group.routeGroupId,
            segmentId: group.modePlan.isMultimodal ? `MULTI(${segments.length})` : 'SEG-1',
            slotId: activeSlotId,
            slotAlias: activeSlotAlias,
            projectLabel: snapshot.settings.providerProjectScopeLabel,
            service: 'ROUTES_API_V2',
            operation: isDryRun ? 'DRY_RUN_ROUTES_SIM' : 'COMPUTE_ROUTES_V2',
            cacheOutcome: isDryRun ? 'DRY_RUN_INTERNAL' : 'MISS',
            retryCount: attempt - 1,
            durationMs: Date.now() - startedAt,
            httpStatus: !isDryRun && physicalRoutesUsed > 0 ? 200 : null,
            providerErrorCode: null,
            actuallySentToGoogle: !isDryRun && physicalRoutesUsed > 0,
            physicalRequestCount: isDryRun ? 0 : physicalRoutesUsed,
            note: scrubSensitiveText(
              isDryRun
                ? `Dry-Run lokal (${finalStatus}, 0 API call).`
                : `${finalStatus}${officialDistanceMeters ? ` (${(officialDistanceMeters / 1000).toFixed(2)} km)` : ''}.`
            ),
          });

          const result: RouteGroupResult = {
            routeGroupId: group.routeGroupId,
            routeFingerprint: group.routeFingerprint,
            status: finalStatus,
            source: resultSource,
            cacheLayerHit: isDryRun ? 'DRY_RUN_SIMULATION' : 'LAYER_4_GOOGLE_MAPS_LIVE',
            resolvedOrigin: originPlace,
            destination: snapshot.settings.destination,
            totalDistanceMeters: officialDistanceMeters,
            totalDistanceKm: metersToKm2Decimals(officialDistanceMeters),
            simulatedPreviewMeters,
            transitDistanceMeters: isOfficialCompleted ? (selected?.transitDistanceMeters ?? 0) : null,
            walkingDistanceMeters: isOfficialCompleted ? (selected?.walkingDistanceMeters ?? 0) : null,
            durationSecondsInfoOnly: isOfficialCompleted ? (selected?.durationSeconds ?? null) : null,
            distanceValidation,
            segments,
            selectionAudit: selection.audit,
            calculatedAt: nowIso,
            // CRITICAL: NEVER set expiresAt for DRY_RUN_MOCK, OUTLIER_JARAK, or non-valid rows so they can NEVER be cached!
            expiresAt: isOfficialCompleted
              ? computeCacheExpiryIso(nowIso, DEFAULT_CACHE_TTL_DAYS)
              : null,
            policyVersion: snapshot.settings.policy.policyVersion,
            algorithmVersion: ALGORITHM_VERSION,
            providerSchemaVersion: PROVIDER_SCHEMA_VERSION,
            cacheSchemaVersion: CACHE_SCHEMA_VERSION,
            transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
            departureProfileKey: group.departureProfileKey,
            humanReason: finalReason,
            notes,
          };

          job.status = isOfficialCompleted ? 'COMPLETED' : 'NEEDS_REVIEW';
          job.checkpointStage = isOfficialCompleted ? 'COMPLETED' : 'NEEDS_REVIEW';
          job.lastErrorCategory = null;
          job.lastErrorMessage = isOfficialCompleted ? null : finalReason;
          job.updatedAt = nowIso;

          const cp = this.buildCheckpoint(
            snapshot,
            'RUNNING',
            isDryRun ? 0 : physicalPlacesUsed,
            isDryRun ? 0 : physicalRoutesUsed,
            isDryRun ? 0 : billableUsed
          );

          const auditEvent: AuditEventRecord = {
            id: `evt_${Date.now()}_${group.routeGroupId}`,
            timestamp: nowIso,
            datasetFingerprint: snapshot.metadata?.datasetFingerprint || 'none',
            jobId: job.jobId,
            routeGroupId: group.routeGroupId,
            action: isDryRun ? 'DRY_RUN_SIMULATION' : 'COMPUTE_ROUTE_LIVE',
            result: result.status,
            errorCategory: null,
            retryCount: attempt - 1,
            source: resultSource,
            message: scrubSensitiveText(
              `${group.routeGroupId} (${group.respondentCount} responden): ${result.status}${
                officialDistanceMeters !== null ? ` — ${(officialDistanceMeters / 1000).toFixed(2)} km` : ''
              }.`
            ),
          };

          const saveRes = await repository.saveJobAndResult({
            snapshot,
            job,
            result,
            place: newlyResolvedPlace,
            checkpoint: cp,
            auditEvent,
            physicalApiLogs: jobLogs,
          });
          if (!saveRes.ok && saveRes.warning) {
            callbacks?.onStorageWarning?.(saveRes.warning);
          }
          callbacks?.onSnapshotUpdate?.({...snapshot});
          return;
        } catch (err) {
          const gwErr =
            err instanceof ProviderGatewayError
              ? err
              : new ProviderGatewayError({
                  category: 'UNKNOWN_PROVIDER_ERROR',
                  message: err instanceof Error ? err.message : String(err),
                });

          const nowIso = new Date().toISOString();
          job.lastErrorCategory = gwErr.category;
          job.lastErrorMessage = scrubSensitiveText(gwErr.message);
          job.updatedAt = nowIso;

          const errLog: PhysicalApiLogRecord = {
            id: `plog_${Date.now()}_${group.routeGroupId}_err_${attempt}`,
            correlationId: `err_${group.routeGroupId}_${attempt}`,
            timestamp: nowIso,
            routeGroupId: group.routeGroupId,
            segmentId: null,
            slotId: activeSlotId,
            slotAlias: activeSlotAlias,
            projectLabel: snapshot.settings.providerProjectScopeLabel,
            service: 'ROUTES_API_V2',
            operation: 'COMPUTE_ROUTE_ERROR',
            cacheOutcome: isDryRun ? 'DRY_RUN_INTERNAL' : 'MISS',
            retryCount: attempt - 1,
            durationMs: 0,
            httpStatus: gwErr.httpStatus ?? null,
            providerErrorCode: gwErr.category,
            actuallySentToGoogle: !isDryRun,
            physicalRequestCount: isDryRun ? 0 : 1,
            note: scrubSensitiveText(`${gwErr.category}: ${gwErr.message}`),
          };

          // Immediate pause on KEY_INVALID / API_NOT_ENABLED / BILLING_DISABLED / QUOTA_EXCEEDED / PROJECT_CONFIGURATION_ERROR
          // STRICT: NEVER auto-rotate API keys to evade quota/billing limits!
          if (gwErr.pauseBatchImmediately) {
            job.status = 'FAILED_RETRYABLE';
            job.checkpointStage = 'FAILED_RETRYABLE';
            this.paused = true;
            this.pauseReason = `${gwErr.category}: ${gwErr.userActionHint}`;

            const cp = this.buildCheckpoint(snapshot, 'PAUSED', 0, 0, 0);
            const auditEvent: AuditEventRecord = {
              id: `evt_${Date.now()}_pause`,
              timestamp: nowIso,
              datasetFingerprint: snapshot.metadata?.datasetFingerprint || 'none',
              jobId: job.jobId,
              routeGroupId: group.routeGroupId,
              action: 'CIRCUIT_BREAKER_PAUSE',
              result: 'PAUSED',
              errorCategory: gwErr.category,
              retryCount: attempt - 1,
              source: resultSource,
              message: scrubSensitiveText(`${gwErr.category}: ${gwErr.message}`),
            };
            await repository.saveJobAndResult({
              snapshot,
              job,
              checkpoint: cp,
              auditEvent,
              physicalApiLogs: [errLog],
            });
            callbacks?.onSnapshotUpdate?.({...snapshot});
            return;
          }

          // Retryable transient / rate-limit error -> exponential backoff on SAME slot (NEVER rotate key!)
          if (gwErr.retryable && attempt <= this.maxRetries) {
            const backoff = this.baseBackoffMs * Math.pow(2, attempt - 1) + Math.floor(Math.random() * 40);
            if (backoff > 0) {
              await new Promise((r) => setTimeout(r, backoff));
            }
            continue;
          }

          // If RATE_LIMITED exhausted retries, pause batch cleanly without auto-rotating keys!
          if (gwErr.category === 'RATE_LIMITED' || gwErr.category === 'RATE_LIMIT') {
            job.status = 'FAILED_RETRYABLE';
            job.checkpointStage = 'FAILED_RETRYABLE';
            this.paused = true;
            this.pauseReason = `${gwErr.category}: ${gwErr.userActionHint}`;
            const cp = this.buildCheckpoint(snapshot, 'PAUSED', 0, 0, 0);
            await repository.saveJobAndResult({
              snapshot,
              job,
              checkpoint: cp,
              physicalApiLogs: [errLog],
              auditEvent: {
                id: `evt_${Date.now()}_ratelimit_pause`,
                timestamp: nowIso,
                datasetFingerprint: snapshot.metadata?.datasetFingerprint || 'none',
                jobId: job.jobId,
                routeGroupId: group.routeGroupId,
                action: 'RATE_LIMIT_PAUSE',
                result: 'PAUSED',
                errorCategory: gwErr.category,
                retryCount: attempt - 1,
                source: resultSource,
                message: scrubSensitiveText(`${gwErr.category}: Batas laju tercapai setelah backoff; dijeda tanpa rotasi key otomatis.`),
              },
            });
            callbacks?.onSnapshotUpdate?.({...snapshot});
            return;
          }

          const finalStatus: OutputCalculationStatus =
            gwErr.category === 'ROUTE_NOT_FOUND' ||
            gwErr.category === 'NO_ROUTE' ||
            gwErr.category === 'MODE_UNSUPPORTED'
              ? 'MODE_TIDAK_TERSEDIA'
              : 'GAGAL_API';

          const failResult: RouteGroupResult = {
            routeGroupId: group.routeGroupId,
            routeFingerprint: group.routeFingerprint,
            status: finalStatus,
            source: resultSource,
            resolvedOrigin: null,
            destination: snapshot.settings.destination,
            totalDistanceMeters: null,
            totalDistanceKm: null,
            transitDistanceMeters: null,
            walkingDistanceMeters: null,
            durationSecondsInfoOnly: null,
            segments: [],
            selectionAudit: null,
            calculatedAt: nowIso,
            expiresAt: null,
            policyVersion: snapshot.settings.policy.policyVersion,
            algorithmVersion: ALGORITHM_VERSION,
            providerSchemaVersion: PROVIDER_SCHEMA_VERSION,
            cacheSchemaVersion: CACHE_SCHEMA_VERSION,
            transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
            departureProfileKey: group.departureProfileKey,
            humanReason: `${gwErr.category}: ${gwErr.message}`,
            notes: [gwErr.userActionHint],
          };

          job.status = gwErr.retryable ? 'FAILED_RETRYABLE' : 'FAILED_FINAL';
          job.checkpointStage = gwErr.retryable ? 'FAILED_RETRYABLE' : 'FAILED_FINAL';
          const cp = this.buildCheckpoint(snapshot, 'RUNNING', 0, 0, 0);
          const auditEvent: AuditEventRecord = {
            id: `evt_${Date.now()}_fail`,
            timestamp: nowIso,
            datasetFingerprint: snapshot.metadata?.datasetFingerprint || 'none',
            jobId: job.jobId,
            routeGroupId: group.routeGroupId,
            action: 'COMPUTE_ROUTE_ERROR',
            result: finalStatus,
            errorCategory: gwErr.category as ProviderErrorCategory,
            retryCount: attempt - 1,
            source: resultSource,
            message: scrubSensitiveText(`${group.routeGroupId} gagal (${gwErr.category}): ${gwErr.message}`),
          };
          await repository.saveJobAndResult({
            snapshot,
            job,
            result: failResult,
            checkpoint: cp,
            auditEvent,
            physicalApiLogs: [errLog],
          });
          callbacks?.onSnapshotUpdate?.({...snapshot});
          return;
        }
      }
    };

    const worker = async (): Promise<void> => {
      while (cursor < queue.length && !this.paused && !this.cancelled) {
        const idx = cursor++;
        const nextJob = queue[idx];
        if (nextJob) {
          await processOneJob(nextJob);
        }
      }
    };

    try {
      const workers = Array.from({length: Math.min(concurrency, Math.max(1, queue.length))}, () =>
        worker()
      );
      await Promise.all(workers);
    } finally {
      const finalState: WorkspaceCheckpoint['batchState'] = this.cancelled
        ? 'CANCELLED'
        : this.paused
          ? 'PAUSED'
          : 'COMPLETED';
      snapshot.checkpoint = this.buildCheckpoint(snapshot, finalState, 0, 0, 0);
      await repository.saveWorkspaceSnapshot(snapshot);
      callbacks?.onSnapshotUpdate?.({...snapshot});
      this.running = false;
    }

    return snapshot;
  }
}
