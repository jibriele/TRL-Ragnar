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
  type CheckpointStopReasonCode,
  type LegacyCacheEntryValidation,
  type LegacyCacheImportReport,
  type NonSecretAppSettings,
  type OutputCalculationStatus,
  type PersistedWorkspaceSnapshot,
  type PhysicalApiLogRecord,
  type PreflightSummary,
  type ProviderErrorCategory,
  type RespondentQueueStatus,
  type ResultSourceType,
  type RouteGroup,
  type RouteGroupResult,
  type RouteJobRecord,
  type RouteJobStatus,
  type RouteSegmentResult,
  type SegmentCacheEntry,
  type ServiceVerificationTier,
  type SlotSwitchAuditRecord,
  type WorkspaceCheckpoint,
} from '../domain/types';
import {verifyTransitServiceEvidence} from '../intelligence/transitRegistry';
import {
  ProviderGatewayError,
  computeCacheExpiryIso,
  executeMultimodalSequence,
  scrubSensitiveText,
  type ProviderServiceHint,
  type RouteProviderGateway,
} from '../provider/googleMapsGateway';
import {metersToKm2Decimals, validateNetworkDistance} from '../routing/distanceValidation';
import {
  buildPlaceQueryFingerprint,
  buildSegmentFingerprint,
  buildSegmentPlaceKey,
} from '../routing/routeGrouping';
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
    const existing: RouteJobRecord | undefined = params.existingJobs[group.routeGroupId];
    const cached: RouteGroupResult | undefined = params.results[group.routeFingerprint];
    const cachedStatus: OutputCalculationStatus | undefined = cached?.status;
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
    // Unlock jobs previously held solely by the deprecated overly-strict OUTLIER_JARAK rule
    if (
      existing &&
      existing.routeFingerprint === group.routeFingerprint &&
      (existing.status === 'QUEUED' ||
        existing.status === 'FAILED_RETRYABLE' ||
        existing.status === 'FAILED_FINAL' ||
        (existing.status === 'NEEDS_REVIEW' && cachedStatus !== 'OUTLIER_JARAK') ||
        existing.status === 'PAUSED')
    ) {
      nextJobs[group.routeGroupId] = {
        ...existing,
        idempotencyKey,
      };
      continue;
    }

    // Preserve interrupted in-flight stage (e.g. after browser refresh / worker restart / partial segment)
    const preservedStage =
      existing &&
      existing.routeFingerprint === group.routeFingerprint &&
      (existing.checkpointStage === 'PLACE_RESOLVED' ||
        existing.checkpointStage === 'SEGMENT_COMPLETED' ||
        existing.checkpointStage === 'ROUTE_REQUESTED' ||
        existing.checkpointStage === 'ROUTE_VALIDATED')
        ? existing.checkpointStage === 'ROUTE_REQUESTED' || existing.checkpointStage === 'ROUTE_VALIDATED'
          ? 'PLACE_RESOLVED'
          : existing.checkpointStage
        : 'PENDING';

    nextJobs[group.routeGroupId] = {
      jobId: existing?.jobId || `job_${group.routeGroupId}`,
      idempotencyKey,
      datasetFingerprint: params.datasetFingerprint,
      routeGroupId: group.routeGroupId,
      routeFingerprint: group.routeFingerprint,
      status: 'READY',
      checkpointStage: preservedStage,
      priorityTier: computePriorityTier(group),
      attemptCount: existing?.attemptCount || 0,
      lastErrorCategory: null,
      lastErrorMessage: null,
      completedSegmentIndices:
        existing && existing.routeFingerprint === group.routeFingerprint
          ? existing.completedSegmentIndices || []
          : [],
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
    const cursor = computeRespondentCheckpointCursor(next);
    next.checkpoint.batchState = reenabledJobCount > 0 || next.checkpoint.pendingJobs > 0 ? 'PAUSED' : 'IDLE';
    next.checkpoint.pauseReason =
      reenabledJobCount > 0 || next.checkpoint.pendingJobs > 0
        ? `Slot aktif dipindahkan ke ${toSlotId} (${toSlotAlias}). Siap melanjutkan dari responden ${cursor.nextPendingRespondentId || 'berikutnya'}.`
        : null;
    next.checkpoint.stopReasonCode = 'NONE';
    next.checkpoint.stopReasonMessage = null;
    next.checkpoint.canAutoContinue = reenabledJobCount > 0 || next.checkpoint.pendingJobs > 0;
    next.checkpoint.requiredAction =
      reenabledJobCount > 0 || next.checkpoint.pendingJobs > 0
        ? 'Klik LANJUTKAN PERHITUNGAN untuk meneruskan antrean pada slot baru.'
        : null;
    next.checkpoint.lastCompletedRespondentId = cursor.lastCompletedRespondentId;
    next.checkpoint.lastCompletedRouteGroupId = cursor.lastCompletedRouteGroupId;
    next.checkpoint.nextPendingRespondentId = cursor.nextPendingRespondentId;
    next.checkpoint.nextPendingRouteGroupId = cursor.nextPendingRouteGroupId;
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
// RESPONDENT CHECKPOINT CURSOR & STOP DIAGNOSTICS
// ============================================================================

const RESUMABLE_JOB_STATUS_SET = new Set<RouteJobStatus>([
  'PENDING',
  'READY',
  'QUEUED',
  'PLACE_RESOLVED',
  'ROUTE_REQUESTED',
  'SEGMENT_COMPLETED',
  'ROUTE_VALIDATED',
  'RUNNING',
  'PAUSED',
  'FAILED_RETRYABLE',
]);

export function isResumableJobStatus(status: RouteJobStatus | undefined): boolean {
  return Boolean(status && RESUMABLE_JOB_STATUS_SET.has(status));
}

export interface StopReasonDiagnostics {
  stopReasonCode: CheckpointStopReasonCode;
  stopReasonMessage: string;
  canAutoContinue: boolean;
  requiredAction: string;
}

export function buildStopReasonDiagnostics(
  code: CheckpointStopReasonCode,
  rawMessage?: string | null,
  serviceHint?: ProviderServiceHint | null
): StopReasonDiagnostics {
  const cleanMsg = rawMessage ? scrubSensitiveText(rawMessage).trim() : '';

  switch (code) {
    case 'QUOTA_EXCEEDED':
    case 'QUOTA':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'Kuota Google Maps API pada project slot aktif telah habis / tercapai.',
        canAutoContinue: false,
        requiredAction:
          'Tunggu reset kuota project Google Cloud, naikkan kuota resmi di Google Cloud Console, atau Export Paket Lanjutan untuk pindah ke akun dengan kuota tersendiri (rotasi key otomatis dilarang).',
      };
    case 'RATE_LIMITED':
    case 'RATE_LIMIT':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'Batas laju permintaan per detik (QPS) Google Maps API tercapai.',
        canAutoContinue: true,
        requiredAction:
          'Tunggu beberapa detik lalu klik LANJUTKAN PERHITUNGAN (atau turunkan konkurensi di Pengaturan).',
      };
    case 'BILLING_DISABLED':
    case 'BILLING':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'Billing Google Cloud pada project slot aktif belum aktif atau bermasalah.',
        canAutoContinue: false,
        requiredAction:
          'Aktifkan / perbaiki akun billing Google Cloud pada project slot ini di Google Cloud Console sebelum melanjutkan.',
      };
    case 'KEY_INVALID':
    case 'AUTHENTICATION':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'API Key pada slot aktif tidak valid, kadaluarsa, atau ditolak oleh Google.',
        canAutoContinue: false,
        requiredAction:
          'Periksa API Key slot aktif di Pengaturan → Kelola 10 Slot API, lakukan Uji Koneksi, atau aktifkan slot project lain yang valid.',
      };
    case 'API_NOT_ENABLED':
    case 'PERMISSION': {
      const apiLabel =
        serviceHint === 'PLACES_API_NEW'
          ? 'Places API (New)'
          : serviceHint === 'ROUTES_API_V2'
            ? 'Routes API'
            : serviceHint === 'ROUTE_MATRIX_V2'
              ? 'Compute Route Matrix API'
              : 'Places API (New) / Routes API';
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || `${apiLabel} belum diaktifkan atau ditolak izinnya pada project slot aktif.`,
        canAutoContinue: false,
        requiredAction: `Aktifkan ${apiLabel} pada project Google Cloud slot ini dan jalankan Uji Koneksi Slot, atau pindah ke slot cadangan pada project berbeda yang sudah aktif.`,
      };
    }
    case 'PROJECT_CONFIGURATION_ERROR':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'Konfigurasi pembatasan API Key / project Google Cloud menolak permintaan server.',
        canAutoContinue: false,
        requiredAction:
          'Perbaiki restriksi API Key di Google Cloud Console atau aktifkan slot project lain di Pengaturan.',
      };
    case 'SERVICE_UNVERIFIED':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'Layanan Google Maps (Places / Routes) atau layanan transit pada slot aktif belum terverifikasi sehat.',
        canAutoContinue: false,
        requiredAction:
          'Klik Uji Koneksi Slot di tahap ini atau di Pengaturan untuk memastikan Places API & Routes API berstatus CONNECTED sebelum melanjutkan.',
      };
    case 'NETWORK_TIMEOUT':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'Permintaan ke Google Maps API mengalami timeout setelah percobaan ulang.',
        canAutoContinue: true,
        requiredAction:
          'Klik LANJUTKAN PERHITUNGAN untuk melanjutkan dari responden berikutnya dengan checkpoint yang tersimpan.',
      };
    case 'NETWORK_TEMPORARY_ERROR':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'Gangguan jaringan sementara saat menghubungi server Google Maps.',
        canAutoContinue: true,
        requiredAction:
          'Periksa koneksi internet server lalu klik LANJUTKAN PERHITUNGAN untuk meneruskan antrean.',
      };
    case 'INTERNAL_PROVIDER_ERROR':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'Server Google Maps mengalami error internal sementara (HTTP 5xx).',
        canAutoContinue: true,
        requiredAction:
          'Tunggu sebentar lalu klik LANJUTKAN PERHITUNGAN untuk melanjutkan sisa antrean.',
      };
    case 'INVALID_REQUEST':
    case 'ROUTE_NOT_FOUND':
    case 'NO_ROUTE':
    case 'MODE_UNSUPPORTED':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'Terdapat responden dengan asal/tujuan tidak valid atau rute tidak ditemukan.',
        canAutoContinue: true,
        requiredAction:
          'Item bermasalah ditandai GAGAL_API / MODE_TIDAK_TERSEDIA; klik LANJUTKAN PERHITUNGAN jika masih ada antrean responden lain.',
      };
    case 'USER_PAUSED':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'Perhitungan dijeda oleh pengguna. Seluruh hasil valid tetap tersimpan.',
        canAutoContinue: true,
        requiredAction: 'Klik LANJUTKAN PERHITUNGAN untuk meneruskan dari checkpoint terakhir.',
      };
    case 'USER_CANCELLED':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'Perhitungan dihentikan oleh pengguna. Progres yang sudah selesai tetap aman.',
        canAutoContinue: true,
        requiredAction: 'Klik LANJUTKAN PERHITUNGAN kapan saja untuk meneruskan responden yang tersisa.',
      };
    case 'INTERRUPTED_REFRESH':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'Sesi terhenti akibat refresh browser atau restart worker/server.',
        canAutoContinue: true,
        requiredAction:
          'Checkpoint dipulihkan otomatis (hasil valid tetap aman). Klik LANJUTKAN PERHITUNGAN untuk meneruskan antrean.',
      };
    case 'STORAGE_ERROR':
      return {
        stopReasonCode: code,
        stopReasonMessage:
          cleanMsg || 'Gagal menyimpan progres ke penyimpanan lokal browser (IndexedDB).',
        canAutoContinue: true,
        requiredAction:
          'Pastikan ruang penyimpanan browser cukup, export Paket Lanjutan sebagai cadangan, lalu klik LANJUTKAN PERHITUNGAN.',
      };
    case 'NONE':
    default:
      return {
        stopReasonCode: code || 'NONE',
        stopReasonMessage: cleanMsg || 'Seluruh antrean perhitungan layak proses telah selesai.',
        canAutoContinue: false,
        requiredAction: 'Tidak ada tindakan yang diperlukan.',
      };
  }
}

export interface RespondentCheckpointCursor {
  lastCompletedRespondentId: string | null;
  lastCompletedRouteGroupId: string | null;
  nextPendingRespondentId: string | null;
  nextPendingRouteGroupId: string | null;
}

export function computeRespondentCheckpointCursor(
  snapshot: PersistedWorkspaceSnapshot,
  preferredLastCompleted?: {respondentId?: string | null; routeGroupId?: string | null}
): RespondentCheckpointCursor {
  const groupById = new Map<string, RouteGroup>();
  for (const g of snapshot.routeGroups) {
    groupById.set(g.routeGroupId, g);
  }

  let lastCompletedRespondentId: string | null = preferredLastCompleted?.respondentId || null;
  let lastCompletedRouteGroupId: string | null = preferredLastCompleted?.routeGroupId || null;

  if (!lastCompletedRespondentId || !lastCompletedRouteGroupId) {
    for (let i = snapshot.rows.length - 1; i >= 0; i--) {
      const row = snapshot.rows[i];
      const res = snapshot.results[row.routeFingerprint];
      const job = snapshot.jobs[row.routeGroupId];
      const isRowCompletedValid =
        (res && isOfficialValidStatus(res.status) && res.source !== 'DRY_RUN_MOCK') ||
        job?.status === 'COMPLETED' ||
        job?.status === 'COMPLETED_FROM_CACHE';
      if (isRowCompletedValid) {
        lastCompletedRespondentId = row.respondentId;
        lastCompletedRouteGroupId = row.routeGroupId || null;
        break;
      }
    }
  }

  let nextPendingRespondentId: string | null = null;
  let nextPendingRouteGroupId: string | null = null;

  const queuedJobs = Object.values(snapshot.jobs)
    .filter((j) => isResumableJobStatus(j.status))
    .sort((a, b) => {
      if (a.priorityTier !== b.priorityTier) return a.priorityTier - b.priorityTier;
      return a.routeGroupId.localeCompare(b.routeGroupId);
    });

  for (const job of queuedJobs) {
    const g = groupById.get(job.routeGroupId);
    const res = snapshot.results[job.routeFingerprint];
    if (res && isOfficialValidStatus(res.status) && res.source !== 'DRY_RUN_MOCK') {
      continue;
    }
    nextPendingRouteGroupId = job.routeGroupId;
    nextPendingRespondentId = g?.respondentIds?.[0] || job.routeGroupId;
    break;
  }

  if (!nextPendingRespondentId) {
    for (const row of snapshot.rows) {
      const res = snapshot.results[row.routeFingerprint];
      const job = snapshot.jobs[row.routeGroupId];
      if (res && isOfficialValidStatus(res.status) && res.source !== 'DRY_RUN_MOCK') {
        continue;
      }
      if (job && isResumableJobStatus(job.status)) {
        nextPendingRespondentId = row.respondentId;
        nextPendingRouteGroupId = row.routeGroupId || null;
        break;
      }
    }
  }

  return {
    lastCompletedRespondentId,
    lastCompletedRouteGroupId,
    nextPendingRespondentId,
    nextPendingRouteGroupId,
  };
}

/**
 * Resolves the canonical queue status for a single respondent row from actual snapshot state.
 * Never claims an eligible respondent is finished without a real valid distance result.
 */
export function classifyRespondentQueueStatus(params: {
  row: PersistedWorkspaceSnapshot['rows'][number];
  group: RouteGroup | null;
  job: RouteJobRecord | null;
  result: RouteGroupResult | null;
}): RespondentQueueStatus {
  const {row, group, job, result} = params;

  if (
    result &&
    result.source !== 'DRY_RUN_MOCK' &&
    result.status !== 'SIMULASI_BUKAN_HASIL_VALID' &&
    isOfficialValidStatus(result.status) &&
    result.totalDistanceMeters !== null &&
    Number.isFinite(result.totalDistanceMeters) &&
    result.totalDistanceMeters > 0
  ) {
    return result.status === 'BERHASIL_DENGAN_PROKSI'
      ? 'COMPLETED_PROXY_ESTIMATE'
      : 'COMPLETED_VALID';
  }

  if (
    row.geoResolution.isBlockedPlaceholder ||
    row.geoResolution.precisionClass === 'UNRESOLVED'
  ) {
    return 'SKIPPED_INVALID_ORIGIN';
  }

  if (
    result &&
    result.source !== 'DRY_RUN_MOCK' &&
    !isOfficialValidStatus(result.status) &&
    (result.status === 'PARTIAL_RESULT' || result.status === 'INCOMPLETE') &&
    result.segments.some((s) => s.status === 'COMPLETED' && (s.distanceMeters ?? 0) > 0)
  ) {
    return 'PARTIAL_RESULT';
  }

  if (
    result &&
    (result.status === 'PERLU_REVIEW' ||
      result.status === 'DILEWATI' ||
      result.status === 'SERVICE_UNVERIFIED' ||
      result.status === 'TRANSFER_BELUM_TERVERIFIKASI' ||
      result.status === 'OUTLIER_JARAK' ||
      result.status === 'MODE_TIDAK_TERSEDIA')
  ) {
    return result.status === 'DILEWATI' ? 'SKIPPED_INVALID_ORIGIN' : 'REVIEW_REQUIRED';
  }

  if (!group?.isEligibleForApi) {
    return 'REVIEW_REQUIRED';
  }

  if (job?.status === 'FAILED_FINAL' || result?.status === 'GAGAL_API' || result?.status === 'GAGAL') {
    return 'FAILED_FINAL';
  }

  if (job?.status === 'FAILED_RETRYABLE') {
    return 'FAILED_RETRYABLE';
  }

  if (
    job?.status === 'RUNNING' ||
    job?.status === 'PLACE_RESOLVED' ||
    job?.status === 'ROUTE_REQUESTED' ||
    job?.status === 'SEGMENT_COMPLETED' ||
    job?.status === 'ROUTE_VALIDATED'
  ) {
    return 'PROCESSING';
  }

  if (
    job?.status === 'READY' ||
    job?.status === 'QUEUED' ||
    job?.status === 'PENDING' ||
    job?.status === 'PAUSED'
  ) {
    return 'QUEUED';
  }

  if (
    row.modePlan.decisionCategory === 'EXPLICIT' ||
    row.modePlan.decisionCategory === 'INFERRED'
  ) {
    return group?.isEligibleForApi ? 'ROUTE_READY' : 'MODE_CLASSIFIED';
  }

  return 'ROUTE_READY';
}

export function isGroupRecoverableHeldTransit(
  snapshot: PersistedWorkspaceSnapshot,
  group: RouteGroup
): boolean {
  if (!group.isEligibleForApi) return false;
  const result: RouteGroupResult | undefined = snapshot.results[group.routeFingerprint];
  const resultStatus: OutputCalculationStatus | undefined = result?.status;
  if (isReusableValidCacheResult(result)) return false;

  const job = snapshot.jobs[group.routeGroupId];
  const hasTransitPlan =
    group.modePlan.isMultimodal ||
    group.modePlan.segments.some((s) => s.requiresServiceVerification || s.isTransit);
  if (!hasTransitPlan) return false;

  if (
    resultStatus === 'SERVICE_UNVERIFIED' ||
    resultStatus === 'TRANSFER_BELUM_TERVERIFIKASI'
  ) {
    return true;
  }

  const overrides = snapshot.portableState?.respondentMeta || {};
  if (
    group.respondentIds.some((id) => {
      const ov = overrides[id];
      return ov?.forcedStatus === 'SERVICE_UNVERIFIED' || ov?.forcedStatus === 'TRANSFER_UNVERIFIED';
    })
  ) {
    return true;
  }

  if (
    job?.status === 'NEEDS_REVIEW' &&
    resultStatus !== 'MODE_TIDAK_TERSEDIA' &&
    resultStatus !== 'PERLU_REVIEW' &&
    resultStatus !== 'DILEWATI'
  ) {
    return true;
  }

  return false;
}

export function countRecoverableHeldTransitRoutes(snapshot: PersistedWorkspaceSnapshot): {
  heldGroupCount: number;
  heldRespondentCount: number;
} {
  let heldGroupCount = 0;
  let heldRespondentCount = 0;
  for (const group of snapshot.routeGroups) {
    if (isGroupRecoverableHeldTransit(snapshot, group)) {
      heldGroupCount += 1;
      heldRespondentCount += group.respondentCount;
    }
  }
  return {heldGroupCount, heldRespondentCount};
}

/**
 * Unlocks eligible transit routes that were previously held with SERVICE_UNVERIFIED
 * or TRANSFER_UNVERIFIED/TRANSFER_BELUM_TERVERIFIKASI so they enter the active execution queue
 * using upgraded verification rules & transit registry without touching COMPLETED_VALID rows.
 */
export function reprocessHeldTransitRoutes(
  snapshot: PersistedWorkspaceSnapshot,
  seedCache?: SeedRouteCacheStore | null
): {
  snapshot: PersistedWorkspaceSnapshot;
  unlockedGroupCount: number;
  unlockedRespondentCount: number;
} {
  const next = structuredClone(snapshot);
  const nowIso = new Date().toISOString();
  let unlockedGroupCount = 0;
  let unlockedRespondentCount = 0;
  const newAuditEvents: AuditEventRecord[] = [];

  for (const group of next.routeGroups) {
    if (!isGroupRecoverableHeldTransit(next, group)) {
      continue;
    }

    const existingResult = next.results[group.routeFingerprint];
    const previousStatus: OutputCalculationStatus =
      existingResult?.status || 'SERVICE_UNVERIFIED';
    const previousReason =
      existingResult?.humanReason ||
      next.jobs[group.routeGroupId]?.lastErrorMessage ||
      'Ditahan pada eksekusi sebelumnya (SERVICE_UNVERIFIED / TRANSFER_UNVERIFIED).';

    // Preserve completed valid partial segments if any exist (never delete valid work!)
    const completedPartialSegments = (existingResult?.segments || []).filter(
      (s) => s.status === 'COMPLETED' && s.distanceMeters !== null && s.distanceMeters > 0 && s.source !== 'DRY_RUN_MOCK'
    );

    if (existingResult) {
      const historyEntry = {
        reprocessedAt: nowIso,
        previousStatus,
        previousReason,
        action: 'REPROCESS_HELD_TRANSIT_ROUTES',
      };
      if (completedPartialSegments.length > 0 && group.modePlan.isMultimodal) {
        next.results[group.routeFingerprint] = {
          ...existingResult,
          status: 'PARTIAL_RESULT',
          totalDistanceMeters: null,
          totalDistanceKm: null,
          segments: completedPartialSegments,
          humanReason: `Dibuka ulang untuk pemrosesan transit (${completedPartialSegments.length} segmen parsial tetap dipertahankan). Alasan sebelumnya: ${previousReason}`,
          notes: [
            ...(existingResult.notes || []),
            `[${nowIso}] REPROCESS_HELD_TRANSIT_ROUTES (status sebelumnya: ${previousStatus}: ${previousReason})`,
          ],
          reprocessHistory: [...(existingResult.reprocessHistory || []), historyEntry],
        };
      } else {
        // Keep history in auditEvents & remove stale unverified result so queue executes cleanly
        delete next.results[group.routeFingerprint];
      }
    }

    // Clear portable forcedStatus override for respondents in this unlocked group
    if (next.portableState?.respondentMeta) {
      for (const rId of group.respondentIds) {
        const ov = next.portableState.respondentMeta[rId];
        if (ov && (ov.forcedStatus === 'SERVICE_UNVERIFIED' || ov.forcedStatus === 'TRANSFER_UNVERIFIED')) {
          next.portableState.respondentMeta[rId] = {
            ...ov,
            forcedStatus: undefined,
            reviewReason: null,
            updatedAt: nowIso,
          };
        }
      }
    }

    const existingJob = next.jobs[group.routeGroupId];
    next.jobs[group.routeGroupId] = {
      jobId: existingJob?.jobId || `job_${group.routeGroupId}`,
      idempotencyKey:
        existingJob?.idempotencyKey ||
        `${next.metadata?.datasetFingerprint || 'ds'}::${group.routeFingerprint}`,
      datasetFingerprint: next.metadata?.datasetFingerprint || 'ds',
      routeGroupId: group.routeGroupId,
      routeFingerprint: group.routeFingerprint,
      status: 'QUEUED',
      checkpointStage:
        completedPartialSegments.length > 0 ? 'SEGMENT_COMPLETED' : 'PENDING',
      priorityTier: computePriorityTier(group),
      attemptCount: existingJob?.attemptCount || 0,
      lastErrorCategory: null,
      lastErrorMessage: null,
      completedSegmentIndices: completedPartialSegments.map((s) => s.segmentIndex),
      updatedAt: nowIso,
    };

    newAuditEvents.push({
      id: `evt_${Date.now()}_${group.routeGroupId}_reproc`,
      timestamp: nowIso,
      datasetFingerprint: next.metadata?.datasetFingerprint || 'none',
      jobId: next.jobs[group.routeGroupId].jobId,
      routeGroupId: group.routeGroupId,
      action: 'REPROCESS_HELD_TRANSIT_ROUTE',
      result: 'QUEUED',
      errorCategory: null,
      retryCount: 0,
      source: 'SYSTEM',
      message: scrubSensitiveText(
        `${group.routeGroupId} (${group.respondentCount} responden) dibuka ulang dari ${previousStatus} ke QUEUED. Alasan sebelumnya: ${previousReason}`
      ),
    });

    unlockedGroupCount += 1;
    unlockedRespondentCount += group.respondentCount;
  }

  if (newAuditEvents.length > 0) {
    next.auditEvents = [...next.auditEvents.slice(-450), ...newAuditEvents];
  }

  const rebuilt = rebuildQueueAndCheckpoint(next, seedCache);
  return {
    snapshot: rebuilt,
    unlockedGroupCount,
    unlockedRespondentCount,
  };
}

export function computeRespondentQueueCounts(
  snapshot: PersistedWorkspaceSnapshot
): Record<RespondentQueueStatus, number> {
  const counts: Record<RespondentQueueStatus, number> = {
    MODE_CLASSIFIED: 0,
    ROUTE_READY: 0,
    CLASSIFIED_READY: 0,
    QUEUED: 0,
    PROCESSING: 0,
    COMPLETED_VALID: 0,
    COMPLETED_PROXY_ESTIMATE: 0,
    PARTIAL_RESULT: 0,
    REVIEW_REQUIRED: 0,
    FAILED_RETRYABLE: 0,
    FAILED_FINAL: 0,
    SKIPPED_INVALID_ORIGIN: 0,
  };

  const groupById = new Map<string, RouteGroup>();
  for (const g of snapshot.routeGroups) {
    groupById.set(g.routeGroupId, g);
  }

  for (const row of snapshot.rows) {
    const group = groupById.get(row.routeGroupId) || null;
    const job = snapshot.jobs[row.routeGroupId] || null;
    const result = snapshot.results[row.routeFingerprint] || null;
    const status = classifyRespondentQueueStatus({row, group, job, result});
    counts[status] += 1;
  }

  return counts;
}

export interface DashboardProgressSummary {
  totalRespondents: number;
  modeClassifiedCount: number;
  readyToCalculateCount: number;
  readyJobsCount: number;
  queuedJobsCount: number;
  processingJobsCount: number;
  completedJobsCount: number;
  heldTransitRecoverableCount: number;
  processingCount: number;
  completedValidCount: number;
  completedProxyCount: number;
  completedOfficialTotalCount: number;
  partialResultCount: number;
  reviewRequiredCount: number;
  skippedInvalidOriginCount: number;
  failedCount: number;
  remainingExecutableRespondents: number;
  remainingExecutableJobs: number;
  queueCounts: Record<RespondentQueueStatus, number>;
}

export function computeDashboardProgressSummary(
  snapshot: PersistedWorkspaceSnapshot
): DashboardProgressSummary {
  const queueCounts = computeRespondentQueueCounts(snapshot);
  const groupById = new Map<string, RouteGroup>();
  for (const g of snapshot.routeGroups) {
    groupById.set(g.routeGroupId, g);
  }

  let modeClassifiedCount = 0;
  for (const row of snapshot.rows) {
    if (
      row.modePlan.decisionCategory === 'EXPLICIT' ||
      row.modePlan.decisionCategory === 'INFERRED'
    ) {
      modeClassifiedCount += 1;
    }
  }

  let remainingExecutableJobs = 0;
  let remainingExecutableRespondents = 0;
  let readyJobsCount = 0;
  let queuedJobsCount = 0;
  let processingJobsCount = 0;
  let completedJobsCount = 0;

  for (const group of snapshot.routeGroups) {
    const job = snapshot.jobs[group.routeGroupId];
    const result = snapshot.results[group.routeFingerprint];
    if (job?.status === 'COMPLETED' || job?.status === 'COMPLETED_FROM_CACHE' || isReusableValidCacheResult(result)) {
      completedJobsCount += 1;
    } else if (
      job?.status === 'RUNNING' ||
      job?.status === 'PLACE_RESOLVED' ||
      job?.status === 'ROUTE_REQUESTED' ||
      job?.status === 'SEGMENT_COMPLETED' ||
      job?.status === 'ROUTE_VALIDATED'
    ) {
      processingJobsCount += 1;
    } else if (job?.status === 'QUEUED' || job?.status === 'PAUSED' || job?.status === 'FAILED_RETRYABLE') {
      queuedJobsCount += 1;
    } else if (job?.status === 'READY' || job?.status === 'PENDING') {
      readyJobsCount += 1;
    }

    if (!group.isEligibleForApi) continue;
    if (isReusableValidCacheResult(result)) continue;
    if (!job || isResumableJobStatus(job.status)) {
      remainingExecutableJobs += 1;
      remainingExecutableRespondents += group.respondentCount;
    }
  }

  const held = countRecoverableHeldTransitRoutes(snapshot);
  const readyToCalculateCount =
    queueCounts.ROUTE_READY +
    queueCounts.MODE_CLASSIFIED +
    queueCounts.CLASSIFIED_READY +
    queueCounts.QUEUED;

  return {
    totalRespondents: snapshot.rows.length,
    modeClassifiedCount,
    readyToCalculateCount,
    readyJobsCount,
    queuedJobsCount,
    processingJobsCount,
    completedJobsCount,
    heldTransitRecoverableCount: held.heldRespondentCount,
    processingCount: queueCounts.PROCESSING,
    completedValidCount: queueCounts.COMPLETED_VALID,
    completedProxyCount: queueCounts.COMPLETED_PROXY_ESTIMATE,
    completedOfficialTotalCount:
      queueCounts.COMPLETED_VALID + queueCounts.COMPLETED_PROXY_ESTIMATE,
    partialResultCount: queueCounts.PARTIAL_RESULT,
    reviewRequiredCount: queueCounts.REVIEW_REQUIRED,
    skippedInvalidOriginCount: queueCounts.SKIPPED_INVALID_ORIGIN,
    failedCount: queueCounts.FAILED_FINAL + queueCounts.FAILED_RETRYABLE,
    remainingExecutableRespondents,
    remainingExecutableJobs,
    queueCounts,
  };
}

/**
 * Rebuilds RouteJobs and WorkspaceCheckpoint consistently from master dataset rows,
 * routeGroups, existing results, and jobs (BAGIAN 6 queue consistency fix).
 * - Preserves ALL completed valid results & physical API request counters.
 * - Auto-queues every CLASSIFIED_READY respondent (never drops eligible rows as "Tidak ada antrean").
 */
export function rebuildQueueAndCheckpoint(
  snapshot: PersistedWorkspaceSnapshot,
  seedCache?: SeedRouteCacheStore | null
): PersistedWorkspaceSnapshot {
  if (!snapshot.metadata || snapshot.rows.length === 0) {
    return {
      ...snapshot,
      checkpoint: null,
    };
  }

  const wasRunning = snapshot.checkpoint?.batchState === 'RUNNING';
  const prevCheckpoint = snapshot.checkpoint;

  const reconciledJobs = initializeJobsForGroups({
    datasetFingerprint: snapshot.metadata.datasetFingerprint,
    routeGroups: snapshot.routeGroups,
    existingJobs: snapshot.jobs,
    results: snapshot.results,
    seedCache,
    destination: snapshot.settings.destination,
  });

  const nextBase: PersistedWorkspaceSnapshot = {
    ...snapshot,
    jobs: reconciledJobs,
  };

  const jobs = Object.values(reconciledJobs);
  const results = Object.values(snapshot.results);
  const queueCounts = computeRespondentQueueCounts(nextBase);
  const cursor = computeRespondentCheckpointCursor(nextBase, {
    respondentId: prevCheckpoint?.lastCompletedRespondentId || null,
    routeGroupId: prevCheckpoint?.lastCompletedRouteGroupId || null,
  });

  const pendingJobs = jobs.filter((j) => isResumableJobStatus(j.status)).length;
  const completedJobs = jobs.filter((j) => j.status === 'COMPLETED').length;
  const cacheHitJobs = jobs.filter((j) => j.status === 'COMPLETED_FROM_CACHE').length;
  const reviewJobs = jobs.filter((j) => j.status === 'NEEDS_REVIEW').length;
  const skippedJobs = jobs.filter((j) => j.status === 'SKIPPED').length;
  const failedJobs = jobs.filter(
    (j) => j.status === 'FAILED_RETRYABLE' || j.status === 'FAILED_FINAL'
  ).length;

  let batchState: WorkspaceCheckpoint['batchState'];
  let stopReasonCode: CheckpointStopReasonCode = prevCheckpoint?.stopReasonCode || 'NONE';
  let stopReasonMessage: string | null = prevCheckpoint?.stopReasonMessage || null;
  let canAutoContinue = pendingJobs > 0;
  let requiredAction: string | null = prevCheckpoint?.requiredAction || null;

  if (pendingJobs === 0) {
    batchState = 'COMPLETED';
    const doneDiag = buildStopReasonDiagnostics('NONE');
    stopReasonCode = 'NONE';
    stopReasonMessage = doneDiag.stopReasonMessage;
    canAutoContinue = false;
    requiredAction = doneDiag.requiredAction;
  } else if (wasRunning) {
    batchState = 'PAUSED';
    const diag = buildStopReasonDiagnostics('INTERRUPTED_REFRESH');
    stopReasonCode = diag.stopReasonCode;
    stopReasonMessage = diag.stopReasonMessage;
    canAutoContinue = true;
    requiredAction = diag.requiredAction;
  } else if (prevCheckpoint?.batchState === 'CANCELLED') {
    batchState = 'CANCELLED';
    const diag = buildStopReasonDiagnostics('USER_CANCELLED');
    stopReasonCode = diag.stopReasonCode;
    stopReasonMessage = diag.stopReasonMessage;
    canAutoContinue = true;
    requiredAction = diag.requiredAction;
  } else if (
    prevCheckpoint?.batchState === 'PAUSED' ||
    completedJobs + cacheHitJobs + failedJobs > 0
  ) {
    batchState = 'PAUSED';
    if (!stopReasonCode || stopReasonCode === 'NONE') {
      stopReasonCode = 'USER_PAUSED';
    }
    const diag = buildStopReasonDiagnostics(stopReasonCode, stopReasonMessage);
    stopReasonMessage = stopReasonMessage || diag.stopReasonMessage;
    canAutoContinue = diag.canAutoContinue || pendingJobs > 0;
    requiredAction =
      requiredAction ||
      `Klik LANJUTKAN PERHITUNGAN untuk memproses ${pendingJobs} grup antrean tersisa mulai dari ${cursor.nextPendingRespondentId || 'antrean berikutnya'}.`;
  } else {
    batchState = 'IDLE';
    stopReasonCode = 'NONE';
    stopReasonMessage = null;
    canAutoContinue = true;
    requiredAction = `Siap memproses ${queueCounts.QUEUED + queueCounts.ROUTE_READY + queueCounts.MODE_CLASSIFIED + queueCounts.CLASSIFIED_READY + queueCounts.FAILED_RETRYABLE} responden (${pendingJobs} grup antrean) mulai dari ${cursor.nextPendingRespondentId || 'responden pertama'}. Klik MULAI HITUNG YANG BELUM SELESAI.`;
  }

  return {
    ...nextBase,
    checkpoint: {
      datasetFingerprint: snapshot.metadata.datasetFingerprint,
      updatedAt: new Date().toISOString(),
      batchState,
      pauseReason: batchState === 'COMPLETED' ? null : stopReasonMessage,
      completedJobs,
      cacheHitJobs,
      seedCacheHitJobs: results.filter((r) => r.cacheLayerHit === 'LAYER_1_SEED_JSON').length,
      dryRunSimulatedJobs: results.filter((r) => r.status === 'SIMULASI_BUKAN_HASIL_VALID').length,
      reviewJobs,
      skippedJobs,
      failedJobs,
      pendingJobs,
      physicalRequestsUsedInScope: prevCheckpoint?.physicalRequestsUsedInScope ?? 0,
      physicalPlacesRequestsUsed: prevCheckpoint?.physicalPlacesRequestsUsed ?? 0,
      physicalRoutesRequestsUsed: prevCheckpoint?.physicalRoutesRequestsUsed ?? 0,
      billableElementsUsedInScope: prevCheckpoint?.billableElementsUsedInScope ?? 0,
      providerProjectScopeId: `${snapshot.settings.providerProjectScopeLabel}#v${snapshot.settings.providerConnectionVersion}`,
      activeSlotId: snapshot.settings.activeSlotId || 'SLOT_01',
      activeSlotAlias: snapshot.settings.providerProjectScopeLabel,
      lastCompletedRespondentId: cursor.lastCompletedRespondentId,
      lastCompletedRouteGroupId: cursor.lastCompletedRouteGroupId,
      nextPendingRespondentId: cursor.nextPendingRespondentId,
      nextPendingRouteGroupId: cursor.nextPendingRouteGroupId,
      currentBatchIndex: prevCheckpoint?.currentBatchIndex ?? 0,
      totalBatches: Math.max(1, Math.ceil(pendingJobs / 25)),
      stopReasonCode,
      stopReasonMessage,
      canAutoContinue,
      requiredAction,
      queueCounts,
    },
  };
}

export function computeRouteDistanceDecomposition(params: {
  segments: RouteSegmentResult[];
  officialDistanceMeters: number | null;
  isProxy: boolean;
  destinationStationSelectionReason?: string | null;
}): {
  observedModeDistanceMeters: number | null;
  inferredAccessDistanceMeters: number | null;
  estimatedFullRouteDistanceMeters: number | null;
  transferCount: number;
  isProxyEstimate: boolean;
  hasInferredLastMile: boolean;
  routeEstimationLabels: Array<'PROXY_ESTIMATE' | 'INFERRED_LAST_MILE' | 'DIRECT_NETWORK'>;
  destinationStationSelectionReason: string | null;
} {
  const {segments, officialDistanceMeters, isProxy, destinationStationSelectionReason} = params;
  const deduped = Array.from(
    new Map(segments.map((s) => [s.segmentIndex, s])).values()
  ).sort((a, b) => a.segmentIndex - b.segmentIndex);

  const hasInferredLastMile = deduped.some(
    (s) => Boolean(s.isInferredAccess) || s.modeEvidence === 'INFERRED_LAST_MILE'
  );
  const transferCount = Math.max(0, deduped.length - 1);
  const isProxyEstimate = Boolean(isProxy || hasInferredLastMile);
  const routeEstimationLabels: Array<'PROXY_ESTIMATE' | 'INFERRED_LAST_MILE' | 'DIRECT_NETWORK'> = [];
  if (isProxy) routeEstimationLabels.push('PROXY_ESTIMATE');
  if (hasInferredLastMile) routeEstimationLabels.push('INFERRED_LAST_MILE');
  if (!isProxy && !hasInferredLastMile) routeEstimationLabels.push('DIRECT_NETWORK');

  if (officialDistanceMeters === null || !Number.isFinite(officialDistanceMeters) || officialDistanceMeters <= 0) {
    return {
      observedModeDistanceMeters: null,
      inferredAccessDistanceMeters: null,
      estimatedFullRouteDistanceMeters: null,
      transferCount,
      isProxyEstimate,
      hasInferredLastMile,
      routeEstimationLabels,
      destinationStationSelectionReason: destinationStationSelectionReason ?? null,
    };
  }

  let observed = 0;
  let inferred = 0;
  for (const seg of deduped) {
    if (seg.status === 'COMPLETED' && seg.distanceMeters !== null && seg.distanceMeters > 0) {
      if (seg.isInferredAccess || seg.modeEvidence === 'INFERRED_LAST_MILE') {
        inferred += Math.round(seg.distanceMeters);
      } else {
        observed += Math.round(seg.distanceMeters);
      }
    }
  }
  if (observed + inferred === 0) {
    observed = Math.round(officialDistanceMeters);
  }

  return {
    observedModeDistanceMeters: observed,
    inferredAccessDistanceMeters: hasInferredLastMile ? inferred : 0,
    estimatedFullRouteDistanceMeters: Math.round(officialDistanceMeters),
    transferCount,
    isProxyEstimate,
    hasInferredLastMile,
    routeEstimationLabels,
    destinationStationSelectionReason: destinationStationSelectionReason ?? null,
  };
}

// ============================================================================
// BATCH JOB RUNNER (4-LAYER CACHE-FIRST, AUTO-CONTINUE CHUNKS, CHECKPOINT)
// ============================================================================

export interface BatchRunnerCallbacks {
  onSnapshotUpdate?: (snapshot: PersistedWorkspaceSnapshot) => void;
  onStorageWarning?: (warning: string) => void;
  onSlotFailoverSwitched?: (info: {fromSlotId: ApiSlotId; toSlotId: ApiSlotId; category: ProviderErrorCategory}) => void;
}

export interface BatchRunnerOptions {
  baseBackoffMs?: number;
  maxRetries?: number;
  batchSize?: number;
  maxConsecutiveTransientFailures?: number;
  resultSourceMode?: 'GOOGLE_MAPS_LIVE' | 'API' | 'DRY_RUN_MOCK';
}

export class BatchJobRunner {
  private paused = false;
  private cancelled = false;
  private running = false;
  private pauseReason: string | null = null;
  private stopReasonCode: CheckpointStopReasonCode = 'NONE';
  private stopServiceHint: ProviderServiceHint | null = null;
  private lastCompletedCursor: {respondentId: string | null; routeGroupId: string | null} = {
    respondentId: null,
    routeGroupId: null,
  };
  private readonly baseBackoffMs: number;
  private readonly maxRetries: number;
  private readonly batchSize: number;
  private readonly maxConsecutiveTransientFailures: number;
  private readonly resultSourceMode: 'GOOGLE_MAPS_LIVE' | 'API' | 'DRY_RUN_MOCK';

  constructor(options: BatchRunnerOptions = {}) {
    this.baseBackoffMs = options.baseBackoffMs ?? 600;
    this.maxRetries = options.maxRetries ?? 2;
    this.batchSize = Math.max(1, options.batchSize ?? 25);
    this.maxConsecutiveTransientFailures = Math.max(1, options.maxConsecutiveTransientFailures ?? 3);
    this.resultSourceMode = options.resultSourceMode ?? 'GOOGLE_MAPS_LIVE';
  }

  public isRunning(): boolean {
    return this.running;
  }

  public requestPause(reason = 'Dijeda oleh pengguna.'): void {
    this.paused = true;
    this.stopReasonCode = 'USER_PAUSED';
    this.pauseReason = reason;
  }

  public requestCancel(): void {
    this.cancelled = true;
    this.paused = false;
    this.stopReasonCode = 'USER_CANCELLED';
    this.pauseReason = 'Dibatalkan oleh pengguna.';
  }

  private buildCheckpoint(
    snapshot: PersistedWorkspaceSnapshot,
    batchState: WorkspaceCheckpoint['batchState'],
    totals: {
      basePhysical: number;
      basePlaces: number;
      baseRoutes: number;
      baseBillable: number;
      sessionPlaces: number;
      sessionRoutes: number;
      sessionBillable: number;
      currentBatchIndex: number;
      totalBatches: number;
    }
  ): WorkspaceCheckpoint {
    const jobs = Object.values(snapshot.jobs);
    const results = Object.values(snapshot.results);
    const cursor = computeRespondentCheckpointCursor(snapshot, this.lastCompletedCursor);

    const pendingCount = jobs.filter((j) => isResumableJobStatus(j.status) && j.status !== 'FAILED_RETRYABLE').length;
    const retryableCount = jobs.filter((j) => j.status === 'FAILED_RETRYABLE').length;
    const effectivePending = pendingCount + retryableCount;

    let diagnostics: StopReasonDiagnostics | null = null;
    if (batchState === 'PAUSED' || batchState === 'CANCELLED') {
      const effectiveCode: CheckpointStopReasonCode =
        this.stopReasonCode !== 'NONE'
          ? this.stopReasonCode
          : this.cancelled
            ? 'USER_CANCELLED'
            : 'USER_PAUSED';
      diagnostics = buildStopReasonDiagnostics(effectiveCode, this.pauseReason, this.stopServiceHint);
    } else if (batchState === 'COMPLETED') {
      diagnostics = buildStopReasonDiagnostics('NONE');
    }

    const queueCounts = computeRespondentQueueCounts(snapshot);

    return {
      datasetFingerprint: snapshot.metadata?.datasetFingerprint || 'none',
      updatedAt: new Date().toISOString(),
      batchState,
      pauseReason: batchState === 'COMPLETED' ? null : (diagnostics?.stopReasonMessage || this.pauseReason),
      completedJobs: jobs.filter((j) => j.status === 'COMPLETED').length,
      cacheHitJobs: jobs.filter((j) => j.status === 'COMPLETED_FROM_CACHE').length,
      seedCacheHitJobs: results.filter((r) => r.cacheLayerHit === 'LAYER_1_SEED_JSON').length,
      dryRunSimulatedJobs: results.filter((r) => r.status === 'SIMULASI_BUKAN_HASIL_VALID').length,
      reviewJobs: jobs.filter((j) => j.status === 'NEEDS_REVIEW').length,
      skippedJobs: jobs.filter((j) => j.status === 'SKIPPED').length,
      failedJobs: jobs.filter(
        (j) => j.status === 'FAILED_RETRYABLE' || j.status === 'FAILED_FINAL'
      ).length,
      pendingJobs: effectivePending,
      physicalRequestsUsedInScope: totals.basePhysical + totals.sessionPlaces + totals.sessionRoutes,
      physicalPlacesRequestsUsed: totals.basePlaces + totals.sessionPlaces,
      physicalRoutesRequestsUsed: totals.baseRoutes + totals.sessionRoutes,
      billableElementsUsedInScope: totals.baseBillable + totals.sessionBillable,
      providerProjectScopeId: `${snapshot.settings.providerProjectScopeLabel}#v${snapshot.settings.providerConnectionVersion}`,
      activeSlotId: snapshot.settings.activeSlotId || 'SLOT_01',
      activeSlotAlias: snapshot.settings.providerProjectScopeLabel,
      lastCompletedRespondentId: cursor.lastCompletedRespondentId,
      lastCompletedRouteGroupId: cursor.lastCompletedRouteGroupId,
      nextPendingRespondentId: cursor.nextPendingRespondentId,
      nextPendingRouteGroupId: cursor.nextPendingRouteGroupId,
      currentBatchIndex: totals.currentBatchIndex,
      totalBatches: totals.totalBatches,
      stopReasonCode: diagnostics ? diagnostics.stopReasonCode : this.stopReasonCode,
      stopReasonMessage: diagnostics ? diagnostics.stopReasonMessage : this.pauseReason,
      canAutoContinue: diagnostics ? diagnostics.canAutoContinue : effectivePending > 0,
      requiredAction: diagnostics ? diagnostics.requiredAction : null,
      queueCounts,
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
    this.stopReasonCode = 'NONE';
    this.stopServiceHint = null;
    this.lastCompletedCursor = {
      respondentId: params.snapshot.checkpoint?.lastCompletedRespondentId || null,
      routeGroupId: params.snapshot.checkpoint?.lastCompletedRouteGroupId || null,
    };

    const snapshot = params.snapshot;
    const {gateway, repository, seedCache, callbacks} = params;
    const isDryRun = this.resultSourceMode === 'DRY_RUN_MOCK';
    const resultSource: ResultSourceType = isDryRun ? 'DRY_RUN_MOCK' : 'GOOGLE_MAPS_LIVE';

    snapshot.jobs = initializeJobsForGroups({
      datasetFingerprint: snapshot.metadata?.datasetFingerprint || 'none',
      routeGroups: snapshot.routeGroups,
      existingJobs: snapshot.jobs,
      results: snapshot.results,
      seedCache,
      destination: snapshot.settings.destination,
    });

    // Explicitly transition eligible READY / PENDING jobs into QUEUED when batch run starts
    for (const job of Object.values(snapshot.jobs)) {
      if (job.status === 'READY' || job.status === 'PENDING') {
        job.status = 'QUEUED';
      }
    }

    const groupById = new Map<string, RouteGroup>();
    for (const g of snapshot.routeGroups) {
      groupById.set(g.routeGroupId, g);
    }

    const basePhysical = snapshot.checkpoint?.physicalRequestsUsedInScope || 0;
    const basePlaces = snapshot.checkpoint?.physicalPlacesRequestsUsed || 0;
    const baseRoutes = snapshot.checkpoint?.physicalRoutesRequestsUsed || 0;
    const baseBillable = snapshot.checkpoint?.billableElementsUsedInScope || 0;

    const counters = {
      basePhysical,
      basePlaces,
      baseRoutes,
      baseBillable,
      sessionPlaces: 0,
      sessionRoutes: 0,
      sessionBillable: 0,
      currentBatchIndex: 0,
      totalBatches: 1,
    };

    const attemptedInRun = new Set<string>();
    const getEligibleQueue = (): RouteJobRecord[] =>
      Object.values(snapshot.jobs)
        .filter(
          (j) =>
            !attemptedInRun.has(j.routeGroupId) &&
            isResumableJobStatus(j.status)
        )
        .sort((a, b) => {
          if (a.priorityTier !== b.priorityTier) return a.priorityTier - b.priorityTier;
          return a.routeGroupId.localeCompare(b.routeGroupId);
        });

    const initialQueueLen = getEligibleQueue().length;
    counters.totalBatches = Math.max(1, Math.ceil(initialQueueLen / this.batchSize));

    const safePersistJob = async (
      saveParams: Parameters<WorkspaceRepository['saveJobAndResult']>[0]
    ): Promise<boolean> => {
      try {
        const saveRes = await repository.saveJobAndResult(saveParams);
        if (!saveRes.ok && saveRes.warning) {
          callbacks?.onStorageWarning?.(saveRes.warning);
        }
        return true;
      } catch (storageErr) {
        const errMsg = storageErr instanceof Error ? storageErr.message : String(storageErr);
        this.paused = true;
        this.stopReasonCode = 'STORAGE_ERROR';
        this.pauseReason = `STORAGE_ERROR: Gagal menyimpan checkpoint ke IndexedDB (${errMsg}).`;
        callbacks?.onStorageWarning?.(this.pauseReason);
        return false;
      }
    };

    snapshot.checkpoint = this.buildCheckpoint(snapshot, 'RUNNING', counters);
    try {
      await repository.saveWorkspaceSnapshot(snapshot);
    } catch (storageErr) {
      const errMsg = storageErr instanceof Error ? storageErr.message : String(storageErr);
      callbacks?.onStorageWarning?.(`Peringatan storage awal: ${errMsg}`);
    }
    callbacks?.onSnapshotUpdate?.({...snapshot});

    const concurrency = Math.max(1, Math.min(4, snapshot.settings.maxConcurrency || 2));
    let consecutiveTransientFailures = 0;

    const processOneJob = async (job: RouteJobRecord): Promise<void> => {
      if (this.paused || this.cancelled) return;
      const group = groupById.get(job.routeGroupId);
      if (!group) return;

      attemptedInRun.add(job.routeGroupId);
      const activeSlotId = snapshot.settings.activeSlotId || 'SLOT_01';
      const activeSlotAlias = snapshot.settings.providerProjectScopeLabel || activeSlotId;
      const lastRespondentInGroup =
        group.respondentIds[group.respondentIds.length - 1] || group.routeGroupId;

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
          if (isValidHit) {
            consecutiveTransientFailures = 0;
            this.lastCompletedCursor = {
              respondentId: lastRespondentInGroup,
              routeGroupId: group.routeGroupId,
            };
          }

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

          const cp = this.buildCheckpoint(snapshot, 'RUNNING', counters);
          const placeFp = buildPlaceQueryFingerprint(group.geoResolution.normalizedQuery);
          await safePersistJob({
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
        consecutiveTransientFailures = 0;
        this.lastCompletedCursor = {
          respondentId: lastRespondentInGroup,
          routeGroupId: group.routeGroupId,
        };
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
        const cp = this.buildCheckpoint(snapshot, 'RUNNING', counters);
        await safePersistJob({
          snapshot,
          job,
          checkpoint: cp,
          physicalApiLogs: [logRow],
        });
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
        let physicalPlacesInAttempt = 0;
        let physicalRoutesInAttempt = 0;
        let billableInAttempt = 0;

        try {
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
            if (!isDryRun && gateway.mode === 'MOCK') {
              throw new ProviderGatewayError({
                category: 'SERVICE_UNVERIFIED',
                retryable: false,
                pauseBatchImmediately: true,
                message:
                  'Mode LIVE tidak boleh menggunakan MockMapsGateway / DRY_RUN_MOCK. Gunakan ServerProxyMapsGateway atau aktifkan Simulasi Dry-Run secara eksplisit.',
              });
            }
            const pStart = Date.now();
            const resolved = await gateway.resolvePlace({
              query: group.geoResolution.normalizedQuery,
              expectedPrecision: group.geoResolution.precisionClass,
              routeGroupId: group.routeGroupId,
            });
            originPlace = resolved.place;
            const sentPlace = !isDryRun && resolved.physicalRequests > 0;
            if (sentPlace) {
              physicalPlacesInAttempt += resolved.physicalRequests;
              billableInAttempt += resolved.physicalRequests;
              counters.sessionPlaces += resolved.physicalRequests;
              counters.sessionBillable += resolved.physicalRequests;
            }
            if (!isDryRun && originPlace.source !== 'DRY_RUN_MOCK') {
              newlyResolvedPlace = {fingerprint: placeFp, place: originPlace};
              snapshot.placeResolutions[placeFp] = originPlace;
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
          if (newlyResolvedPlace && !isDryRun) {
            // Persist resolved origin place immediately so interrupted route calls never re-spend Places quota
            await safePersistJob({
              snapshot,
              job,
              place: newlyResolvedPlace,
              checkpoint: this.buildCheckpoint(snapshot, 'RUNNING', counters),
            });
          }

          // ==================================================================
          // LAYER 4: COMPUTE ROUTES (Segment Cache -> Single-Mode vs Sequential Multimodal)
          // ==================================================================
          job.checkpointStage = 'ROUTE_REQUESTED';
          let segments: RouteSegmentResult[] = [];
          let candidates = [];
          let destinationStationSelectionReason: string | null = null;
          const newSegmentCacheEntries: SegmentCacheEntry[] = [];

          if (group.modePlan.isMultimodal) {
            if (!isDryRun && gateway.mode === 'MOCK') {
              throw new ProviderGatewayError({
                category: 'SERVICE_UNVERIFIED',
                retryable: false,
                pauseBatchImmediately: true,
                message:
                  'Mode LIVE tidak boleh menggunakan MockMapsGateway / DRY_RUN_MOCK. Gunakan ServerProxyMapsGateway atau aktifkan Simulasi Dry-Run secara eksplisit.',
              });
            }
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
              segmentCache: isDryRun ? undefined : snapshot.segmentCache,
              resultSource: isDryRun ? 'DRY_RUN_MOCK' : 'GOOGLE_MAPS_LIVE',
              routeGroupId: group.routeGroupId,
              onSegmentCompleted: async (segmentsSoFar, cacheEntriesSoFar) => {
                if (isDryRun) return;
                const completedIdx = segmentsSoFar
                  .filter((s) => s.status === 'COMPLETED' && s.source !== 'DRY_RUN_MOCK')
                  .map((s) => s.segmentIndex);
                job.completedSegmentIndices = completedIdx;
                job.checkpointStage = 'SEGMENT_COMPLETED';
                const partialIso = new Date().toISOString();
                const partialResult: RouteGroupResult = {
                  routeGroupId: group.routeGroupId,
                  routeFingerprint: group.routeFingerprint,
                  status: 'PARTIAL_RESULT',
                  source: resultSource,
                  cacheLayerHit: 'LAYER_4_GOOGLE_MAPS_LIVE',
                  resolvedOrigin: originPlace!,
                  destination: snapshot.settings.destination,
                  totalDistanceMeters: null,
                  totalDistanceKm: null,
                  transitDistanceMeters: null,
                  walkingDistanceMeters: null,
                  durationSecondsInfoOnly: null,
                  segments: segmentsSoFar,
                  selectionAudit: null,
                  calculatedAt: partialIso,
                  expiresAt: null,
                  policyVersion: snapshot.settings.policy.policyVersion,
                  algorithmVersion: ALGORITHM_VERSION,
                  providerSchemaVersion: PROVIDER_SCHEMA_VERSION,
                  cacheSchemaVersion: CACHE_SCHEMA_VERSION,
                  transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
                  departureProfileKey: group.departureProfileKey,
                  humanReason: `${completedIdx.length}/${group.modePlan.segments.length} segmen multimoda selesai; checkpoint segmen tersimpan.`,
                  notes: ['Checkpoint segmen multimoda parsial (belum final).'],
                };
                await safePersistJob({
                  snapshot,
                  job,
                  result: partialResult,
                  segmentCacheEntries: cacheEntriesSoFar,
                  checkpoint: this.buildCheckpoint(snapshot, 'RUNNING', counters),
                });
              },
            });
            candidates = [mm.candidate];
            segments = mm.segments;
            destinationStationSelectionReason = mm.destinationStationSelectionReason;
            if (!isDryRun && mm.newlyComputedCacheEntries.length > 0) {
              newSegmentCacheEntries.push(...mm.newlyComputedCacheEntries);
            }
            if (!isDryRun) {
              physicalRoutesInAttempt += mm.physicalRequests;
              billableInAttempt += mm.billableElements;
              counters.sessionRoutes += mm.physicalRequests;
              counters.sessionBillable += mm.billableElements;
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

            // Single-Mode Persistent Segment Cache Check (0 API calls when matching origin+dest+mode+service+profile+versions)
            const singleSegFp = buildSegmentFingerprint({
              origin: originPlace,
              destination: snapshot.settings.destination,
              canonicalModeId: segPlan.canonicalModeId,
              serviceId: segPlan.serviceId,
              departureProfileKey: group.departureProfileKey,
            });
            const segCacheHit = !isDryRun ? snapshot.segmentCache?.[singleSegFp] : undefined;
            const segCacheValid =
              Boolean(segCacheHit) &&
              (segCacheHit!.source as string) !== 'DRY_RUN_MOCK' &&
              segCacheHit!.algorithmVersion === ALGORITHM_VERSION &&
              segCacheHit!.transitRegistryVersion === TRANSIT_REGISTRY_VERSION &&
              isCacheEntryFresh(segCacheHit!.expiresAt) &&
              segCacheHit!.segment.status === 'COMPLETED' &&
              (segCacheHit!.segment.distanceMeters ?? 0) > 0 &&
              (!segPlan.requiresServiceVerification ||
                (segCacheHit!.candidateObservedSteps?.length
                  ? verifyTransitServiceEvidence({
                      expectedModeId: segPlan.canonicalModeId,
                      observedSteps: segCacheHit!.candidateObservedSteps,
                    }).verified
                  : segCacheHit!.segment.serviceVerificationStatus === 'VERIFIED'));

            if (segCacheValid && segCacheHit) {
              const nowIso = new Date().toISOString();
              const cachedSeg: RouteSegmentResult = {
                ...segCacheHit.segment,
                segmentIndex: 1,
                rawModeText: segPlan.rawSegmentText,
                source: 'CACHE_GOOGLE_MAPS',
                cacheHitSource: 'SEGMENT_CACHE',
              };
              const distMeters = Math.round(cachedSeg.distanceMeters || 0);
              const cachedResult: RouteGroupResult = {
                routeGroupId: group.routeGroupId,
                routeFingerprint: group.routeFingerprint,
                status: group.geoResolution.isProxy
                  ? 'BERHASIL_DENGAN_PROKSI'
                  : 'BERHASIL_DARI_CACHE',
                source: 'CACHE_GOOGLE_MAPS',
                cacheLayerHit: 'SEGMENT_CACHE',
                resolvedOrigin: originPlace,
                destination: snapshot.settings.destination,
                totalDistanceMeters: distMeters,
                totalDistanceKm: metersToKm2Decimals(distMeters),
                transitDistanceMeters: cachedSeg.transitDistanceMeters ?? 0,
                walkingDistanceMeters: cachedSeg.walkingAccessMeters ?? 0,
                durationSecondsInfoOnly: cachedSeg.durationSeconds ?? null,
                distanceValidation: validateNetworkDistance({
                  origin: originPlace,
                  destination: snapshot.settings.destination,
                  networkDistanceMeters: distMeters,
                  segments: [cachedSeg],
                  isMultimodal: false,
                }),
                segments: [cachedSeg],
                selectionAudit: null,
                calculatedAt: nowIso,
                expiresAt: segCacheHit.expiresAt,
                policyVersion: snapshot.settings.policy.policyVersion,
                algorithmVersion: ALGORITHM_VERSION,
                providerSchemaVersion: PROVIDER_SCHEMA_VERSION,
                cacheSchemaVersion: CACHE_SCHEMA_VERSION,
                transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
                departureProfileKey: group.departureProfileKey,
                humanReason: `Jarak diambil dari Segment Cache (${(distMeters / 1000).toFixed(2)} km) — 0 permintaan Google Maps API.`,
                notes: [
                  `Segment Cache Hit (${singleSegFp}) — 0 API call.`,
                  ...(group.geoResolution.proxyMethodNote ? [group.geoResolution.proxyMethodNote] : []),
                ],
              };
              job.status = 'COMPLETED_FROM_CACHE';
              job.checkpointStage = 'COMPLETED';
              job.completedSegmentIndices = [1];
              job.lastErrorCategory = null;
              job.lastErrorMessage = null;
              job.updatedAt = nowIso;
              consecutiveTransientFailures = 0;
              this.lastCompletedCursor = {
                respondentId: lastRespondentInGroup,
                routeGroupId: group.routeGroupId,
              };
              jobLogs.push({
                id: `plog_${Date.now()}_${group.routeGroupId}_segcache`,
                correlationId: `segc_${group.routeGroupId}`,
                timestamp: nowIso,
                routeGroupId: group.routeGroupId,
                segmentId: 'SEG-1',
                slotId: activeSlotId,
                slotAlias: activeSlotAlias,
                projectLabel: snapshot.settings.providerProjectScopeLabel,
                service: 'ROUTES_API_V2',
                operation: 'SEGMENT_CACHE_HIT',
                cacheOutcome: 'HIT_IDB',
                retryCount: 0,
                durationMs: 0,
                httpStatus: null,
                providerErrorCode: null,
                actuallySentToGoogle: false,
                physicalRequestCount: 0,
                note: `Segment Cache Hit untuk ${group.routeGroupId} (0 API call).`,
              });
              const cp = this.buildCheckpoint(snapshot, 'RUNNING', counters);
              await safePersistJob({
                snapshot,
                job,
                result: cachedResult,
                place: newlyResolvedPlace,
                checkpoint: cp,
                physicalApiLogs: jobLogs,
                auditEvent: {
                  id: `evt_${Date.now()}_${group.routeGroupId}_segc`,
                  timestamp: nowIso,
                  datasetFingerprint: snapshot.metadata?.datasetFingerprint || 'none',
                  jobId: job.jobId,
                  routeGroupId: group.routeGroupId,
                  action: 'SEGMENT_CACHE_HIT',
                  result: cachedResult.status,
                  errorCategory: null,
                  retryCount: 0,
                  source: 'CACHE_GOOGLE_MAPS',
                  message: scrubSensitiveText(
                    `${group.routeGroupId} (${group.respondentCount} responden): ${cachedResult.status} dari Segment Cache (0 API call).`
                  ),
                },
              });
              callbacks?.onSnapshotUpdate?.({...snapshot});
              return;
            }

            if (!isDryRun && gateway.mode === 'MOCK') {
              throw new ProviderGatewayError({
                category: 'SERVICE_UNVERIFIED',
                retryable: false,
                pauseBatchImmediately: true,
                message:
                  'Mode LIVE tidak boleh menggunakan MockMapsGateway / DRY_RUN_MOCK. Gunakan ServerProxyMapsGateway atau aktifkan Simulasi Dry-Run secara eksplisit.',
              });
            }

            const routeRes = await gateway.computeRoutes({
              origin: originPlace,
              destination: snapshot.settings.destination,
              travelMode: segPlan.providerTravelMode,
              expectedCanonicalModeId: segPlan.canonicalModeId,
              departureProfile: snapshot.settings.departureProfile,
              routeGroupId: group.routeGroupId,
              segmentId: 'SEG-1',
              regionHint: {
                kecamatan: group.geoResolution.kecamatan,
                kotaKabupaten: group.geoResolution.kotaKabupaten,
              },
            });
            candidates = routeRes.candidates;
            if (!isDryRun) {
              physicalRoutesInAttempt += routeRes.physicalRequests;
              billableInAttempt += routeRes.billableElements;
              counters.sessionRoutes += routeRes.physicalRequests;
              counters.sessionBillable += routeRes.billableElements;
            }
          }

          // ==================================================================
          // APPLY POLICY: RESPONDENT-FIRST, DISTANCE-SECOND + GEODESIC GUARD
          // ==================================================================
          let selection = selectBestRouteCandidate({
            modePlan: group.modePlan,
            geoResolution: group.geoResolution,
            candidates,
            destination: snapshot.settings.destination,
            policy: snapshot.settings.policy,
            successStatusOverride: 'BERHASIL_GOOGLE_MAPS',
          });

          // Honest Proxy Feeder+Transit fallback (e.g. M-013 Kabupaten Tangerang + TransJakarta)
          // ONLY when origin is an administrative proxy and direct TRANSIT returned unverified/empty
          if (
            !group.modePlan.isMultimodal &&
            !isOfficialValidStatus(selection.status) &&
            group.geoResolution.isProxy &&
            group.modePlan.segments[0]?.canonicalModeId === 'TRANSJAKARTA' &&
            selection.status !== 'PERLU_REVIEW'
          ) {
            const feederSegPlan = {
              ...group.modePlan.segments[0],
              segmentIndex: 1,
              rawSegmentText: 'Akses Pengumpan Menuju Simpul TransJakarta',
              canonicalModeId: 'ANGKOT' as const,
              canonicalLabel: 'Angkutan Pengumpan / Bus Menuju Simpul TransJakarta (Proksi)',
              providerTravelMode: 'DRIVE' as const,
              segmentRole: 'ACCESS_FEEDER' as const,
              granularRole: 'PUBLIC_TRANSPORT_FEEDER' as const,
              serviceCategory: 'ANGKUTAN_UMUM_LOKAL' as const,
              serviceId: 'angkot',
              isTransit: false,
              requiresServiceVerification: false,
            };
            const mainTjPlan = {
              ...group.modePlan.segments[0],
              segmentIndex: 2,
              segmentRole: 'MAIN_MODE' as const,
              granularRole: 'PUBLIC_TRANSPORT_TRUNK' as const,
            };
            const proxyFallbackPlan = {
              ...group.modePlan,
              isMultimodal: true,
              segments: [feederSegPlan, mainTjPlan],
            };
            const mmFallback = await executeMultimodalSequence({
              gateway,
              origin: originPlace,
              destination: snapshot.settings.destination,
              modePlan: proxyFallbackPlan,
              geoResolution: group.geoResolution,
              departureProfile: snapshot.settings.departureProfile,
              segmentCache: isDryRun ? undefined : snapshot.segmentCache,
              resultSource: isDryRun ? 'DRY_RUN_MOCK' : 'GOOGLE_MAPS_LIVE',
              routeGroupId: group.routeGroupId,
            });
            const fbSel = selectBestRouteCandidate({
              modePlan: proxyFallbackPlan,
              geoResolution: group.geoResolution,
              candidates: [mmFallback.candidate],
              destination: snapshot.settings.destination,
              policy: snapshot.settings.policy,
              successStatusOverride: 'BERHASIL_GOOGLE_MAPS',
            });
            if (isOfficialValidStatus(fbSel.status)) {
              selection = fbSel;
              segments = mmFallback.segments;
              if (!isDryRun && mmFallback.newlyComputedCacheEntries.length > 0) {
                newSegmentCacheEntries.push(...mmFallback.newlyComputedCacheEntries);
              }
              if (!isDryRun) {
                physicalRoutesInAttempt += mmFallback.physicalRequests;
                billableInAttempt += mmFallback.billableElements;
                counters.sessionRoutes += mmFallback.physicalRequests;
                counters.sessionBillable += mmFallback.billableElements;
              }
            }
          }

          const nowIso = new Date().toISOString();
          const selected = selection.selected;

          if (!group.modePlan.isMultimodal && segments.length === 0 && group.modePlan.segments[0]) {
            const segPlan = group.modePlan.segments[0];
            if (selected) {
              const firstTransitStep = selected.observedSteps.find((s) => s.travelMode === 'TRANSIT');
              const lastTransitStep = [...selected.observedSteps].reverse().find((s) => s.travelMode === 'TRANSIT');
              const svcCheck = segPlan.requiresServiceVerification
                ? verifyTransitServiceEvidence({
                    expectedModeId: segPlan.canonicalModeId,
                    observedSteps: selected.observedSteps,
                  })
                : null;
              const svcTier: ServiceVerificationTier = svcCheck
                ? svcCheck.verified
                  ? svcCheck.tier
                  : 'INFERRED_SERVICE'
                : 'NOT_APPLICABLE';
              const builtSeg: RouteSegmentResult = {
                segmentIndex: 1,
                rawModeText: segPlan.rawSegmentText,
                canonicalModeId: segPlan.canonicalModeId,
                segmentRole: segPlan.segmentRole,
                granularRole: segPlan.granularRole,
                serviceCategory: segPlan.serviceCategory,
                serviceId: segPlan.serviceId,
                serviceNameObserved: svcCheck?.observedLine || firstTransitStep?.lineName || segPlan.canonicalLabel,
                agencyNameObserved: svcCheck?.observedAgency || firstTransitStep?.agencyName || null,
                lineNameObserved: svcCheck?.observedLine || firstTransitStep?.lineName || firstTransitStep?.lineShortName || null,
                vehicleTypeObserved: svcCheck?.observedVehicleTypes[0] || firstTransitStep?.vehicleType || null,
                departureStopObserved: firstTransitStep?.departureStop || svcCheck?.observedStops[0] || null,
                arrivalStopObserved: lastTransitStep?.arrivalStop || firstTransitStep?.arrivalStop || null,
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
                serviceVerificationStatus: segPlan.requiresServiceVerification ? 'VERIFIED' : 'NOT_APPLICABLE',
                serviceVerificationTier: svcTier,
                serviceVerificationReason: svcCheck?.reason || null,
                serviceVerificationEvidence: svcCheck?.evidenceMatched || [],
                serviceMissingEvidence: svcCheck?.missingEvidence || [],
                transferVerificationStatus: 'NOT_APPLICABLE',
                hubVerificationTier: 'NOT_APPLICABLE',
                hubCoordinateSource: null,
                transferHubName: null,
                transferNote: null,
                cacheHitSource: isDryRun ? 'DRY_RUN_MOCK' : 'GOOGLE_MAPS_LIVE',
                status: 'COMPLETED',
                errorMessage: null,
              };
              segments = [builtSeg];

              if (!isDryRun && builtSeg.distanceMeters && builtSeg.distanceMeters > 0) {
                const segFp = buildSegmentFingerprint({
                  origin: originPlace,
                  destination: snapshot.settings.destination,
                  canonicalModeId: segPlan.canonicalModeId,
                  serviceId: segPlan.serviceId,
                  departureProfileKey: group.departureProfileKey,
                });
                newSegmentCacheEntries.push({
                  segmentFingerprint: segFp,
                  originKey: buildSegmentPlaceKey(originPlace),
                  destinationKey: buildSegmentPlaceKey(snapshot.settings.destination),
                  canonicalModeId: segPlan.canonicalModeId,
                  serviceId: segPlan.serviceId,
                  departureProfileKey: group.departureProfileKey,
                  algorithmVersion: ALGORITHM_VERSION,
                  transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
                  source: 'GOOGLE_MAPS_LIVE',
                  calculatedAt: nowIso,
                  expiresAt: computeCacheExpiryIso(nowIso, DEFAULT_CACHE_TTL_DAYS),
                  segment: builtSeg,
                  candidateObservedSteps: selected.observedSteps,
                });
              }
            } else if (candidates.length > 0 && selection.status === 'SERVICE_UNVERIFIED') {
              const sample = candidates[0];
              const firstTransitStep = sample.observedSteps.find((s) => s.travelMode === 'TRANSIT');
              const lastTransitStep = [...sample.observedSteps].reverse().find((s) => s.travelMode === 'TRANSIT');
              const svcCheck = verifyTransitServiceEvidence({
                expectedModeId: segPlan.canonicalModeId,
                observedSteps: sample.observedSteps,
              });
              segments = [
                {
                  segmentIndex: 1,
                  rawModeText: segPlan.rawSegmentText,
                  canonicalModeId: segPlan.canonicalModeId,
                  segmentRole: segPlan.segmentRole,
                  granularRole: segPlan.granularRole,
                  serviceCategory: segPlan.serviceCategory,
                  serviceId: segPlan.serviceId,
                  serviceNameObserved: svcCheck.observedLine,
                  agencyNameObserved: svcCheck.observedAgency,
                  lineNameObserved: svcCheck.observedLine,
                  vehicleTypeObserved: svcCheck.observedVehicleTypes[0] || firstTransitStep?.vehicleType || null,
                  departureStopObserved: firstTransitStep?.departureStop || null,
                  arrivalStopObserved: lastTransitStep?.arrivalStop || firstTransitStep?.arrivalStop || null,
                  originLabel: originPlace.displayName,
                  originPlaceId: originPlace.placeId,
                  originLat: originPlace.lat,
                  originLng: originPlace.lng,
                  destinationLabel: snapshot.settings.destination.displayName,
                  destinationPlaceId: snapshot.settings.destination.placeId,
                  destinationLat: snapshot.settings.destination.lat,
                  destinationLng: snapshot.settings.destination.lng,
                  distanceMeters: null,
                  walkingAccessMeters: null,
                  transitDistanceMeters: null,
                  durationSeconds: null,
                  source: resultSource,
                  serviceVerificationStatus: 'SERVICE_UNVERIFIED',
                  serviceVerificationTier: 'SERVICE_UNVERIFIED',
                  serviceVerificationReason: svcCheck.reason,
                  serviceVerificationEvidence: svcCheck.evidenceMatched,
                  serviceMissingEvidence: svcCheck.missingEvidence,
                  transferVerificationStatus: 'NOT_APPLICABLE',
                  hubVerificationTier: 'NOT_APPLICABLE',
                  hubCoordinateSource: null,
                  transferHubName: null,
                  transferNote: null,
                  cacheHitSource: isDryRun ? 'DRY_RUN_MOCK' : 'GOOGLE_MAPS_LIVE',
                  unverifiedCandidateEvidence: candidates.map((c) => {
                    const ts = c.observedSteps.find((s) => s.travelMode === 'TRANSIT');
                    const sc = verifyTransitServiceEvidence({
                      expectedModeId: segPlan.canonicalModeId,
                      observedSteps: c.observedSteps,
                    });
                    return {
                      vehicleType: sc.observedVehicleTypes[0] || ts?.vehicleType || null,
                      agencyName: sc.observedAgency || ts?.agencyName || null,
                      lineName: sc.observedLine || ts?.lineName || ts?.lineShortName || null,
                      departureStop: ts?.departureStop || null,
                      arrivalStop: ts?.arrivalStop || null,
                      distanceMeters: c.totalDistanceMeters,
                      missingEvidence: sc.missingEvidence,
                    };
                  }),
                  status: 'INCOMPLETE',
                  errorMessage: svcCheck.reason,
                },
              ];
            }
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
                'Jarak jaringan gagal validasi integritas segmen dan ditahan untuk audit.';
              notes.push(finalReason);
            } else if (distanceValidation.hasAnomalyWarning && distanceValidation.anomalyWarningReason) {
              notes.push(distanceValidation.anomalyWarningReason);
            }
          } else {
            officialDistanceMeters = null;
            if (
              !isDryRun &&
              (selection.status === 'INCOMPLETE' ||
                selection.status === 'SERVICE_UNVERIFIED' ||
                selection.status === 'TRANSFER_BELUM_TERVERIFIKASI') &&
              segments.some((s) => s.status === 'COMPLETED' && (s.distanceMeters ?? 0) > 0)
            ) {
              finalStatus = 'PARTIAL_RESULT';
              finalReason =
                'Sebagian segmen multimoda selesai dan tersimpan, tetapi segmen lanjutan belum memperoleh jarak valid (PARTIAL_RESULT — tidak dilakukan penjumlahan penuh atau fabrikasi segmen).';
              notes.push(finalReason);
            }
          }

          const isOfficialCompleted = !isDryRun && isOfficialValidStatus(finalStatus) && officialDistanceMeters !== null;
          if (isOfficialCompleted) {
            consecutiveTransientFailures = 0;
            this.lastCompletedCursor = {
              respondentId: lastRespondentInGroup,
              routeGroupId: group.routeGroupId,
            };
          } else if (!isDryRun) {
            consecutiveTransientFailures = 0;
          }

          const distDecomp = computeRouteDistanceDecomposition({
            segments,
            officialDistanceMeters: isDryRun ? simulatedPreviewMeters : officialDistanceMeters,
            isProxy: group.geoResolution.isProxy,
            destinationStationSelectionReason,
          });
          if (distDecomp.hasInferredLastMile && distDecomp.inferredAccessDistanceMeters !== null) {
            notes.push(
              `Pemisahan Jarak: Observed Mode = ${((distDecomp.observedModeDistanceMeters || 0) / 1000).toFixed(2)} km; Inferred Last-Mile = ${(distDecomp.inferredAccessDistanceMeters / 1000).toFixed(2)} km; Total Estimasi = ${((distDecomp.estimatedFullRouteDistanceMeters || 0) / 1000).toFixed(2)} km [${distDecomp.routeEstimationLabels.join(', ')}].`
            );
          }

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
            httpStatus: !isDryRun && physicalRoutesInAttempt > 0 ? 200 : null,
            providerErrorCode: null,
            actuallySentToGoogle: !isDryRun && physicalRoutesInAttempt > 0,
            physicalRequestCount: isDryRun ? 0 : physicalRoutesInAttempt,
            note: scrubSensitiveText(
              isDryRun
                ? `Dry-Run lokal (${finalStatus}, 0 API call).`
                : `${finalStatus}${officialDistanceMeters ? ` (${(officialDistanceMeters / 1000).toFixed(2)} km)` : ''}.`
            ),
          });

          const allSegmentsFromSegCache =
            !isDryRun &&
            physicalRoutesInAttempt === 0 &&
            segments.length > 0 &&
            segments.every((s) => s.cacheHitSource === 'SEGMENT_CACHE');

          const result: RouteGroupResult = {
            routeGroupId: group.routeGroupId,
            routeFingerprint: group.routeFingerprint,
            status: finalStatus,
            source: allSegmentsFromSegCache ? 'CACHE_GOOGLE_MAPS' : resultSource,
            cacheLayerHit: isDryRun
              ? 'DRY_RUN_SIMULATION'
              : allSegmentsFromSegCache
                ? 'SEGMENT_CACHE'
                : 'LAYER_4_GOOGLE_MAPS_LIVE',
            resolvedOrigin: originPlace,
            destination: snapshot.settings.destination,
            totalDistanceMeters: officialDistanceMeters,
            totalDistanceKm: metersToKm2Decimals(officialDistanceMeters),
            simulatedPreviewMeters,
            observedModeDistanceMeters: isDryRun ? null : distDecomp.observedModeDistanceMeters,
            inferredAccessDistanceMeters: isDryRun ? null : distDecomp.inferredAccessDistanceMeters,
            estimatedFullRouteDistanceMeters: isDryRun ? null : distDecomp.estimatedFullRouteDistanceMeters,
            transferCount: distDecomp.transferCount,
            destinationStationSelectionReason: distDecomp.destinationStationSelectionReason,
            isProxyEstimate: distDecomp.isProxyEstimate,
            hasInferredLastMile: distDecomp.hasInferredLastMile,
            routeEstimationLabels: distDecomp.routeEstimationLabels,
            transitDistanceMeters: isOfficialCompleted ? (selected?.transitDistanceMeters ?? 0) : null,
            walkingDistanceMeters: isOfficialCompleted ? (selected?.walkingDistanceMeters ?? 0) : null,
            durationSecondsInfoOnly: isOfficialCompleted ? (selected?.durationSeconds ?? null) : null,
            distanceValidation,
            segments,
            selectionAudit: selection.audit,
            calculatedAt: nowIso,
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

          const cp = this.buildCheckpoint(snapshot, 'RUNNING', counters);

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

          await safePersistJob({
            snapshot,
            job,
            result,
            place: newlyResolvedPlace,
            segmentCacheEntries:
              !isDryRun && newSegmentCacheEntries.length > 0 ? newSegmentCacheEntries : undefined,
            checkpoint: cp,
            auditEvent,
            physicalApiLogs: jobLogs,
          });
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
          if (!isDryRun) {
            counters.sessionRoutes += 1;
            counters.sessionBillable += 1;
          }

          // If backend proxy performed failover to a verified standby slot on a DIFFERENT GCP project
          // (allowed for QUOTA_EXCEEDED, RATE_LIMITED, KEY_INVALID, API_NOT_ENABLED, PROJECT_CONFIGURATION_ERROR;
          // strictly forbidden for BILLING_DISABLED and INVALID_REQUEST), sync local slot and continue!
          const failoverEligibleCategory =
            gwErr.category === 'QUOTA_EXCEEDED' ||
            gwErr.category === 'QUOTA' ||
            gwErr.category === 'RATE_LIMITED' ||
            gwErr.category === 'RATE_LIMIT' ||
            gwErr.category === 'KEY_INVALID' ||
            gwErr.category === 'AUTHENTICATION' ||
            gwErr.category === 'API_NOT_ENABLED' ||
            gwErr.category === 'PERMISSION' ||
            gwErr.category === 'PROJECT_CONFIGURATION_ERROR';
          if (gwErr.failoverSwitchedToSlotId && failoverEligibleCategory) {
            const fromSlot = snapshot.settings.activeSlotId || 'SLOT_01';
            const toSlot = gwErr.failoverSwitchedToSlotId;
            const switched = switchProviderConnection(snapshot, {
              slotId: toSlot,
              slotAlias: toSlot,
              projectLabel: `Failover:${toSlot}`,
              reason: `Failover otomatis aman dari ${fromSlot} ke ${toSlot} karena ${gwErr.category}.`,
            });
            snapshot.settings = switched.snapshot.settings;
            snapshot.slotSwitchLogs = switched.snapshot.slotSwitchLogs;
            snapshot.auditEvents = switched.snapshot.auditEvents;
            job.status = 'READY';
            job.lastErrorCategory = null;
            job.lastErrorMessage = null;
            attemptedInRun.delete(job.routeGroupId);
            callbacks?.onSlotFailoverSwitched?.({
              fromSlotId: fromSlot,
              toSlotId: toSlot,
              category: gwErr.category,
            });
            await safePersistJob({
              snapshot,
              job,
              checkpoint: this.buildCheckpoint(snapshot, 'RUNNING', counters),
            });
            callbacks?.onSnapshotUpdate?.({...snapshot});
            return;
          }

          const errLog: PhysicalApiLogRecord = {
            id: `plog_${Date.now()}_${group.routeGroupId}_err_${attempt}`,
            correlationId: `err_${group.routeGroupId}_${attempt}`,
            timestamp: nowIso,
            routeGroupId: group.routeGroupId,
            segmentId: null,
            slotId: activeSlotId,
            slotAlias: activeSlotAlias,
            projectLabel: snapshot.settings.providerProjectScopeLabel,
            service: gwErr.serviceHint || 'ROUTES_API_V2',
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

          // Immediate pause on KEY_INVALID / API_NOT_ENABLED / BILLING_DISABLED / QUOTA_EXCEEDED / SERVICE_UNVERIFIED / PROJECT_CONFIGURATION_ERROR
          // STRICT: NEVER auto-rotate API keys to evade quota/billing limits!
          if (gwErr.pauseBatchImmediately) {
            job.status = 'FAILED_RETRYABLE';
            job.checkpointStage = 'FAILED_RETRYABLE';
            this.paused = true;
            this.stopReasonCode = gwErr.category;
            this.stopServiceHint = gwErr.serviceHint || null;
            this.pauseReason = `${gwErr.category}: ${gwErr.userActionHint}`;

            const cp = this.buildCheckpoint(snapshot, 'PAUSED', counters);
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
            await safePersistJob({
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
            this.stopReasonCode = gwErr.category;
            this.stopServiceHint = gwErr.serviceHint || null;
            this.pauseReason = `${gwErr.category}: ${gwErr.userActionHint}`;
            const cp = this.buildCheckpoint(snapshot, 'PAUSED', counters);
            await safePersistJob({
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

          // Transient failure after retries: preserve partial segments if any, mark FAILED_RETRYABLE, and pause after N consecutive transient outages
          if (gwErr.retryable) {
            consecutiveTransientFailures++;
            job.status = 'FAILED_RETRYABLE';
            job.checkpointStage = 'FAILED_RETRYABLE';
            this.stopReasonCode = gwErr.category;
            this.stopServiceHint = gwErr.serviceHint || null;

            const shouldPauseForOutage =
              consecutiveTransientFailures >= this.maxConsecutiveTransientFailures;
            if (shouldPauseForOutage) {
              this.paused = true;
              this.pauseReason = `${gwErr.category}: ${consecutiveTransientFailures} kali kegagalan jaringan/server berturut-turut (${gwErr.message}).`;
            }

            const cp = this.buildCheckpoint(
              snapshot,
              shouldPauseForOutage ? 'PAUSED' : 'RUNNING',
              counters
            );
            await safePersistJob({
              snapshot,
              job,
              checkpoint: cp,
              physicalApiLogs: [errLog],
              auditEvent: {
                id: `evt_${Date.now()}_transient_err`,
                timestamp: nowIso,
                datasetFingerprint: snapshot.metadata?.datasetFingerprint || 'none',
                jobId: job.jobId,
                routeGroupId: group.routeGroupId,
                action: shouldPauseForOutage ? 'TRANSIENT_OUTAGE_PAUSE' : 'JOB_FAILED_RETRYABLE',
                result: shouldPauseForOutage ? 'PAUSED' : 'FAILED_RETRYABLE',
                errorCategory: gwErr.category,
                retryCount: attempt - 1,
                source: resultSource,
                message: scrubSensitiveText(
                  `${group.routeGroupId} gagal sementara (${gwErr.category}): ${gwErr.message}`
                ),
              },
            });
            callbacks?.onSnapshotUpdate?.({...snapshot});
            return;
          }

          const existingPartial = snapshot.results[group.routeFingerprint];
          const completedPartialSegments = (existingPartial?.segments || []).filter(
            (s) => s.status === 'COMPLETED' && (s.distanceMeters ?? 0) > 0 && s.source !== 'DRY_RUN_MOCK'
          );
          const hasPartialSegments = completedPartialSegments.length > 0 && group.modePlan.isMultimodal;

          const finalStatus: OutputCalculationStatus = hasPartialSegments
            ? 'PARTIAL_RESULT'
            : gwErr.category === 'ROUTE_NOT_FOUND' ||
                gwErr.category === 'NO_ROUTE' ||
                gwErr.category === 'MODE_UNSUPPORTED'
              ? 'MODE_TIDAK_TERSEDIA'
              : 'GAGAL_API';

          const failResult: RouteGroupResult = {
            routeGroupId: group.routeGroupId,
            routeFingerprint: group.routeFingerprint,
            status: finalStatus,
            source: resultSource,
            resolvedOrigin: existingPartial?.resolvedOrigin || null,
            destination: snapshot.settings.destination,
            totalDistanceMeters: null,
            totalDistanceKm: null,
            transitDistanceMeters: null,
            walkingDistanceMeters: null,
            durationSecondsInfoOnly: null,
            segments: hasPartialSegments ? completedPartialSegments : [],
            selectionAudit: null,
            calculatedAt: nowIso,
            expiresAt: null,
            policyVersion: snapshot.settings.policy.policyVersion,
            algorithmVersion: ALGORITHM_VERSION,
            providerSchemaVersion: PROVIDER_SCHEMA_VERSION,
            cacheSchemaVersion: CACHE_SCHEMA_VERSION,
            transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
            departureProfileKey: group.departureProfileKey,
            humanReason: hasPartialSegments
              ? `${completedPartialSegments.length}/${group.modePlan.segments.length} segmen tersimpan, segmen lanjutan gagal (${gwErr.category}: ${gwErr.message}) — PARTIAL_RESULT.`
              : `${gwErr.category}: ${gwErr.message}`,
            notes: [gwErr.userActionHint],
          };

          job.status = hasPartialSegments ? 'NEEDS_REVIEW' : 'FAILED_FINAL';
          job.checkpointStage = hasPartialSegments ? 'NEEDS_REVIEW' : 'FAILED_FINAL';
          const cp = this.buildCheckpoint(snapshot, 'RUNNING', counters);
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
          await safePersistJob({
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

    try {
      // Chunked auto-continue loop: finishes one batch chunk, saves boundary checkpoint,
      // and AUTOMATICALLY continues to the next batch until queue completes or a real stop condition triggers!
      while (!this.paused && !this.cancelled) {
        const batchQueue = getEligibleQueue().slice(0, this.batchSize);
        if (batchQueue.length === 0) break;

        counters.currentBatchIndex += 1;
        let batchCursor = 0;

        const worker = async (): Promise<void> => {
          while (batchCursor < batchQueue.length && !this.paused && !this.cancelled) {
            const idx = batchCursor++;
            const nextJob = batchQueue[idx];
            if (nextJob) {
              await processOneJob(nextJob);
            }
          }
        };

        const workers = Array.from(
          {length: Math.min(concurrency, Math.max(1, batchQueue.length))},
          () => worker()
        );
        await Promise.all(workers);

        if (!this.paused && !this.cancelled) {
          snapshot.checkpoint = this.buildCheckpoint(snapshot, 'RUNNING', counters);
          try {
            await repository.saveWorkspaceSnapshot(snapshot);
          } catch (storageErr) {
            const errMsg = storageErr instanceof Error ? storageErr.message : String(storageErr);
            this.paused = true;
            this.stopReasonCode = 'STORAGE_ERROR';
            this.pauseReason = `STORAGE_ERROR: Gagal menyimpan checkpoint antar-batch (${errMsg}).`;
          }
          callbacks?.onSnapshotUpdate?.({...snapshot});
        }
      }
    } finally {
      const remainingQueueCount = Object.values(snapshot.jobs).filter((j) =>
        isResumableJobStatus(j.status)
      ).length;

      let finalState: WorkspaceCheckpoint['batchState'];
      if (this.cancelled) {
        finalState = 'CANCELLED';
        if (this.stopReasonCode === 'NONE') this.stopReasonCode = 'USER_CANCELLED';
      } else if (this.paused || remainingQueueCount > 0) {
        finalState = 'PAUSED';
        if (this.stopReasonCode === 'NONE' && remainingQueueCount > 0) {
          this.stopReasonCode = 'INTERRUPTED_REFRESH';
          this.pauseReason =
            this.pauseReason ||
            `Masih terdapat ${remainingQueueCount} grup antrean yang belum selesai.`;
        }
      } else {
        finalState = 'COMPLETED';
        this.stopReasonCode = 'NONE';
        this.pauseReason = null;
      }

      snapshot.checkpoint = this.buildCheckpoint(snapshot, finalState, counters);
      try {
        await repository.saveWorkspaceSnapshot(snapshot);
      } catch (storageErr) {
        const errMsg = storageErr instanceof Error ? storageErr.message : String(storageErr);
        callbacks?.onStorageWarning?.(`Gagal menyimpan checkpoint akhir: ${errMsg}`);
      }
      callbacks?.onSnapshotUpdate?.({...snapshot});
      this.running = false;
    }

    return snapshot;
  }
}
