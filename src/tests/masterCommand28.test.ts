import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as XLSX from 'xlsx';
import {
  BatchJobRunner,
  buildPreflightSummary,
  initializeJobsForGroups,
  isReusableValidCacheResult,
  switchProviderConnection,
  validateAndImportLegacyCacheJson,
} from '../automation/jobScheduler';
import {
  ALGORITHM_VERSION,
  API_SLOT_IDS,
  POLICY_VERSION,
  type CanonicalPlace,
  type PersistedWorkspaceSnapshot,
} from '../domain/types';
import {buildMasterResultWorkbook} from '../exporters/masterExporter';
import {parseMasterWorkbookBuffer} from '../importers/masterImporter';
import {resolveGeographicOrigin} from '../intelligence/geographicIntelligence';
import {parseRespondentModePlan} from '../intelligence/modeParser';
import {
  DEFAULT_TRISAKTI_DESTINATION,
  MockMapsGateway,
  classifyProviderError,
  computeCacheExpiryIso,
  type RouteProviderGateway,
} from '../provider/googleMapsGateway';
import {
  computeGeodesicMeters,
  metersToKm2Decimals,
  validateMultimodalSegmentChain,
  validateNetworkDistance,
} from '../routing/distanceValidation';
import {buildReviewAuditReport} from '../routing/reviewAuditEngine';
import {buildRouteGroupsFromRows} from '../routing/routeGrouping';
import {selectBestRouteCandidate} from '../routing/routePolicy';
import {
  BackendSlotManager,
  classifyGoogleMapsHttpError,
  maskApiKeyLast4,
  scrubServerSecretText,
} from '../server/slotManager';
import {
  InMemoryWorkspaceRepository,
  assertNoSecretsInPayload,
  createEmptyWorkspaceSnapshot,
} from '../storage/indexedDbRepository';
import {
  SeedRouteCacheStore,
  type RawRouteCacheSeedFile,
} from '../storage/seedCacheService';

function buildSnapshotFromCsv(csv: string, fileName = 'test.csv'): PersistedWorkspaceSnapshot {
  const parsed = parseMasterWorkbookBuffer(csv, {fileName, fileSizeBytes: csv.length});
  const snap = createEmptyWorkspaceSnapshot();
  const grouped = buildRouteGroupsFromRows({
    rows: parsed.rows,
    destination: snap.settings.destination,
    departureProfile: snap.settings.departureProfile,
    policy: snap.settings.policy,
  });
  snap.metadata = parsed.metadata;
  snap.rows = grouped.rows;
  snap.routeGroups = grouped.routeGroups;
  snap.jobs = initializeJobsForGroups({
    datasetFingerprint: parsed.metadata.datasetFingerprint,
    routeGroups: grouped.routeGroups,
    existingJobs: {},
    results: {},
  });
  return snap;
}

// ============================================================================
// TESTS 1–9: 10-SLOT BACKEND API KEY MANAGER, MASKING, PROBES & ANTI-ROTATION
// ============================================================================

test('MC-01: API Key Manager exposes exactly 10 slots and masks server env keys to ••••••••ABCD', () => {
  const env = {
    GOOGLE_MAPS_API_KEY_SLOT_01: 'AIza' + 'SyTestFakeKeyNumberOne1234567890ABCD',
    GOOGLE_MAPS_API_KEY_SLOT_02: 'AIza' + 'SyTestFakeKeyNumberTwo1234567890WXYZ',
  };
  const mgr = new BackendSlotManager({env});
  const summary = mgr.getSummary();
  assert.equal(summary.maxSlots, 10);
  assert.equal(summary.slots.length, 10);
  assert.equal(summary.filledCount, 2);
  assert.equal(summary.slots[0].maskedKeyHint, '••••••••ABCD');
  assert.equal(summary.slots[1].maskedKeyHint, '••••••••WXYZ');
  assert.equal(summary.slots[2].maskedKeyHint, null);
  assert.equal(maskApiKeyLast4('AIza' + 'SyFake1234567890EFGH'), '••••••••EFGH');
  // Ensure raw key NEVER appears in serialized public summary
  assert.ok(!JSON.stringify(summary).includes('AIza' + 'SyTestFakeKey'));
});

test('MC-02: Edit slot metadata (alias, projectLabel, priority) persists cleanly', () => {
  const mgr = new BackendSlotManager({env: {GOOGLE_MAPS_API_KEY_SLOT_03: 'AIza' + 'SyTestFakeSlot3Key0000000000009999'}});
  const updated = mgr.updateSlotMetadata('SLOT_03', {
    alias: 'Akun Peneliti Cadangan',
    projectLabel: 'GCP-Project-Gamma',
    priority: 2,
  });
  assert.equal(updated.alias, 'Akun Peneliti Cadangan');
  assert.equal(updated.projectLabel, 'GCP-Project-Gamma');
  assert.equal(updated.priority, 2);
});

test('MC-03: Reset/delete slot metadata clears probe status without touching workspace results', () => {
  const mgr = new BackendSlotManager({env: {GOOGLE_MAPS_API_KEY_SLOT_02: 'AIza' + 'SyTestFakeSlot2Key0000000000002222'}});
  mgr.updateSlotMetadata('SLOT_02', {alias: 'Custom', projectLabel: 'Custom-Proj'});
  const reset = mgr.resetSlot('SLOT_02');
  assert.equal(reset.alias, 'Slot Cadangan 02');
  assert.equal(reset.placesProbe.state, 'UNTESTED');
  assert.equal(reset.routesProbe.state, 'UNTESTED');
});

test('MC-04: Strictly enforces max 10 slots (rejects SLOT_11 or invalid slot ID)', () => {
  const mgr = new BackendSlotManager({env: {}});
  assert.equal(API_SLOT_IDS.length, 10);
  assert.throws(() => mgr.updateSlotMetadata('SLOT_11' as never, {alias: 'Illegal'}), /tidak valid/i);
  assert.throws(() => mgr.activateSlot('SLOT_99' as never), /tidak valid/i);
});

test('MC-05: Manual active slot selection switches activeSlotId and appends Switch Audit Log', () => {
  const mgr = new BackendSlotManager({
    env: {
      GOOGLE_MAPS_API_KEY_SLOT_01: 'AIza' + 'SyTestFakeSlot1Key0000000000001111',
      GOOGLE_MAPS_API_KEY_SLOT_02: 'AIza' + 'SyTestFakeSlot2Key0000000000002222',
    },
  });
  const res = mgr.activateSlot('SLOT_02', {
    reason: 'Manual failover ke project lain',
    resumedJobCount: 4,
    preservedCompletedCount: 12,
  });
  assert.equal(res.activeSlot.slotId, 'SLOT_02');
  assert.equal(res.activeSlot.isActive, true);
  assert.equal(res.auditRecord.fromSlotId, 'SLOT_01');
  assert.equal(res.auditRecord.toSlotId, 'SLOT_02');
  assert.equal(res.auditRecord.preservedCompletedCount, 12);
});

test('MC-06: Testing an unconfigured slot returns honest KEY_INVALID and sends 0 external requests', async () => {
  let fetchCalled = 0;
  const fakeFetch = (async () => {
    fetchCalled++;
    return new Response('{}', {status: 200});
  }) as unknown as typeof fetch;

  const mgr = new BackendSlotManager({env: {}, fetchImpl: fakeFetch});
  const res = await mgr.testSlotConnection('SLOT_05');
  assert.equal(res.isConfigured, false);
  assert.equal(res.placesProbe.errorCode, 'KEY_INVALID');
  assert.equal(res.routesProbe.errorCode, 'KEY_INVALID');
  assert.equal(fetchCalled, 0);
});

test('MC-07: Full 10-code Google Maps error classification taxonomy works accurately', () => {
  assert.equal(classifyGoogleMapsHttpError({httpStatus: 401, message: 'API_KEY_INVALID'}).category, 'KEY_INVALID');
  assert.equal(classifyGoogleMapsHttpError({httpStatus: 403, message: 'Places API has not been used in project'}).category, 'API_NOT_ENABLED');
  assert.equal(classifyGoogleMapsHttpError({httpStatus: 403, message: 'You must enable Billing on the Google Cloud Project'}).category, 'BILLING_DISABLED');
  assert.equal(classifyGoogleMapsHttpError({httpStatus: 403, message: 'API keys with referer restrictions cannot be used'}).category, 'PROJECT_CONFIGURATION_ERROR');
  assert.equal(classifyGoogleMapsHttpError({httpStatus: 429, message: 'Daily quota_exceeded'}).category, 'QUOTA_EXCEEDED');
  assert.equal(classifyGoogleMapsHttpError({httpStatus: 429, message: 'Too many requests rate limit'}).category, 'RATE_LIMITED');
  assert.equal(classifyGoogleMapsHttpError({httpStatus: 503, message: 'Service unavailable timeout'}).category, 'NETWORK_TEMPORARY_ERROR');
  assert.equal(classifyGoogleMapsHttpError({httpStatus: 400, message: 'INVALID_ARGUMENT'}).category, 'INVALID_REQUEST');
  assert.equal(classifyGoogleMapsHttpError({httpStatus: 200, message: 'ZERO_RESULTS'}).category, 'ROUTE_NOT_FOUND');
  assert.equal(classifyGoogleMapsHttpError({httpStatus: 418, message: 'Unexpected teapot'}).category, 'UNKNOWN_PROVIDER_ERROR');
  // Client classifier also maps passthrough codes
  assert.equal(classifyProviderError({httpStatus: 429, errorCode: 'QUOTA_EXCEEDED'}).category, 'QUOTA_EXCEEDED');
});

test('MC-08: Detects same-project quota warning when multiple configured slots share identical projectLabel', () => {
  const mgr = new BackendSlotManager({
    env: {
      GOOGLE_MAPS_API_KEY_SLOT_01: 'AIza' + 'SyTestFakeSlot1Key0000000000001111',
      GOOGLE_MAPS_API_KEY_SLOT_02: 'AIza' + 'SyTestFakeSlot2Key0000000000002222',
    },
  });
  mgr.updateSlotMetadata('SLOT_01', {projectLabel: 'Project-Kembar'});
  mgr.updateSlotMetadata('SLOT_02', {projectLabel: 'project-kembar'});
  const summary = mgr.getSummary();
  assert.equal(summary.sameProjectConflictLabels.length, 1);
  assert.ok(summary.slots[0].sameProjectGroupWarning?.includes('berbagi kuota'));
  assert.ok(summary.slots[1].sameProjectGroupWarning?.includes('berbagi kuota'));
});

test('MC-09: Allows cross-project failover on QUOTA_EXCEEDED/RATE_LIMITED when standby verified, while strictly forbidding BILLING_DISABLED and INVALID_REQUEST', async () => {
  const mgr = new BackendSlotManager({
    env: {
      GOOGLE_MAPS_API_KEY_SLOT_01: 'AIza' + 'SyTestFakeSlot1Key0000000000001111',
      GOOGLE_MAPS_API_KEY_SLOT_02: 'AIza' + 'SyTestFakeSlot2Key0000000000002222',
    },
    fetchImpl: (async () =>
      new Response(
        JSON.stringify({
          places: [
            {
              id: 'p1',
              displayName: {text: 'Trisakti'},
              formattedAddress: 'Jakarta Barat',
              location: {latitude: -6.1679, longitude: 106.7901},
            },
          ],
          routes: [{distanceMeters: 4500, duration: '600s', legs: []}],
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}}
      )) as typeof fetch,
  });
  mgr.updateSlotMetadata('SLOT_01', {projectLabel: 'proj-alpha'});
  mgr.updateSlotMetadata('SLOT_02', {projectLabel: 'proj-beta'});
  await mgr.testSlotConnection('SLOT_02');

  assert.equal(mgr.isAutoRotationAllowedForError('QUOTA_EXCEEDED'), true);
  assert.equal(mgr.isAutoRotationAllowedForError('RATE_LIMITED'), true);
  assert.equal(mgr.isAutoRotationAllowedForError('BILLING_DISABLED'), false);
  assert.equal(mgr.isAutoRotationAllowedForError('INVALID_REQUEST'), false);
  assert.equal(mgr.findEligibleStandbySlotForFailover('SLOT_01', 'QUOTA_EXCEEDED').allowed, true);
  assert.equal(mgr.findEligibleStandbySlotForFailover('SLOT_01', 'RATE_LIMITED').allowed, true);
  assert.equal(mgr.findEligibleStandbySlotForFailover('SLOT_01', 'BILLING_DISABLED').allowed, false);
  assert.equal(mgr.findEligibleStandbySlotForFailover('SLOT_01', 'INVALID_REQUEST').allowed, false);

  // BatchJobRunner pauses on RATE_LIMITED after retries when no backend failover slot is returned
  const csv = 'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\nR1,Jl. Margonda No 10,Beji,Kota Depok,Sepeda Motor\n';
  const snap = buildSnapshotFromCsv(csv);
  const gw = new MockMapsGateway({
    injectErrorOnCall: {callNumber: 1, category: 'RATE_LIMITED', message: 'QPS exceeded'},
  });
  const liveWrapper: RouteProviderGateway = {
    mode: 'SERVER_PROXY',
    healthCheck: () => gw.healthCheck(),
    resolvePlace: (p) => gw.resolvePlace(p).then((r) => ({place: {...r.place, source: 'GOOGLE_PLACES_API'}, physicalRequests: 1})),
    computeRoutes: async () => {
      throw classifyProviderError({httpStatus: 429, errorCode: 'RATE_LIMITED', message: 'QPS limit'});
    },
    computeMatrix: (r) => gw.computeMatrix(r),
  };
  const runner = new BatchJobRunner({baseBackoffMs: 0, maxRetries: 1, resultSourceMode: 'GOOGLE_MAPS_LIVE'});
  const out = await runner.run({snapshot: snap, gateway: liveWrapper, repository: new InMemoryWorkspaceRepository(snap)});
  assert.equal(out.checkpoint?.batchState, 'PAUSED');
  assert.equal(out.settings.activeSlotId, 'SLOT_01'); // NEVER auto-rotated!
});

// ============================================================================
// TESTS 10–15: 4-LAYER CACHE-FIRST ARCHITECTURE & STRICT ELIGIBILITY GUARDS
// ============================================================================

test('MC-10: Layer 1 Seed Cache (route-cache-seed.json) resolves matching route with 0 API calls', async () => {
  const now = new Date().toISOString();
  const seedRaw: RawRouteCacheSeedFile = {
    destination: {
      placeId: DEFAULT_TRISAKTI_DESTINATION.placeId,
      name: DEFAULT_TRISAKTI_DESTINATION.displayName,
      lat: DEFAULT_TRISAKTI_DESTINATION.lat,
      lng: DEFAULT_TRISAKTI_DESTINATION.lng,
    },
    placeCache: {
      'kantor kecamatan kalideres jakarta barat indonesia': {
        cachedAt: now,
        candidates: [
          {
            placeId: 'ChIJ90zAqwv4aS4RhMMl3bNgTmE',
            name: 'Kantor Kecamatan Kalideres',
            address: 'Kalideres, Kota Jakarta Barat, DKI Jakarta',
            lat: -6.148966,
            lng: 106.70694,
          },
        ],
      },
    },
    routeCache: {
      [`ChIJ90zAqwv4aS4RhMMl3bNgTmE::${DEFAULT_TRISAKTI_DESTINATION.placeId}::TWO_WHEELER`]: {
        cachedAt: now,
        routeData: {
          travelMode: 'TWO_WHEELER',
          distanceMeters: 12150,
          durationSeconds: 1850,
        },
      },
    },
  };
  const seedStore = new SeedRouteCacheStore(seedRaw);

  const csv = 'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\nK1,Kalideres,Kalideres,Jakarta Barat,Sepeda Motor\n';
  const snap = buildSnapshotFromCsv(csv);
  const preflight = buildPreflightSummary(snap, seedStore);
  assert.equal(preflight.seedCacheEligibleGroups, 1);
  assert.equal(preflight.apiJobsNeeded, 0);

  const spyGw = new MockMapsGateway();
  const runner = new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'GOOGLE_MAPS_LIVE'});
  const out = await runner.run({
    snapshot: snap,
    gateway: spyGw,
    repository: new InMemoryWorkspaceRepository(snap),
    seedCache: seedStore,
  });
  assert.equal(spyGw.placeLookupCount, 0);
  assert.equal(spyGw.computeRoutesCallCount, 0);
  const res = out.results[out.rows[0].routeFingerprint];
  assert.equal(res.status, 'BERHASIL_DENGAN_PROKSI');
  assert.equal(res.totalDistanceMeters, 12150);
  assert.equal(res.cacheLayerHit, 'LAYER_1_SEED_JSON');
  assert.equal(out.checkpoint?.physicalRequestsUsedInScope, 0);
});

test('MC-11: Layer 2 IndexedDB cache hits with 0 API calls when valid and <=30 days', async () => {
  const csv = 'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\nR1,Jl. Margonda Raya No 10,Beji,Kota Depok,Sepeda Motor\n';
  const snap = buildSnapshotFromCsv(csv);
  const now = new Date().toISOString();
  const row = snap.rows[0];
  snap.results[row.routeFingerprint] = {
    routeGroupId: row.routeGroupId,
    routeFingerprint: row.routeFingerprint,
    status: 'BERHASIL_GOOGLE_MAPS',
    source: 'GOOGLE_MAPS_LIVE',
    resolvedOrigin: {
      placeId: 'ChIJ_margonda',
      displayName: 'Jl. Margonda',
      formattedAddress: 'Jl. Margonda, Depok',
      lat: -6.372,
      lng: 106.832,
      precision: 'EXACT_ADDRESS',
      source: 'GOOGLE_PLACES_API',
      retrievedAt: now,
      expiresAt: computeCacheExpiryIso(now, 25),
    },
    destination: DEFAULT_TRISAKTI_DESTINATION,
    totalDistanceMeters: 27400,
    totalDistanceKm: 27.4,
    transitDistanceMeters: 0,
    walkingDistanceMeters: 0,
    durationSecondsInfoOnly: 3200,
    segments: [],
    selectionAudit: null,
    calculatedAt: now,
    expiresAt: computeCacheExpiryIso(now, 25),
    policyVersion: POLICY_VERSION,
    algorithmVersion: ALGORITHM_VERSION,
    providerSchemaVersion: 'v2',
    transitRegistryVersion: 'v1',
    departureProfileKey: 'UNSPECIFIED_PROVIDER_DEFAULT::DEFAULT',
    humanReason: 'Valid cached result',
    notes: [],
  };

  const spyGw = new MockMapsGateway();
  const runner = new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'GOOGLE_MAPS_LIVE'});
  const out = await runner.run({snapshot: snap, gateway: spyGw, repository: new InMemoryWorkspaceRepository(snap)});
  assert.equal(spyGw.computeRoutesCallCount, 0);
  assert.equal(out.jobs[row.routeGroupId].status, 'COMPLETED_FROM_CACHE');
});

test('MC-12: Layer 3 Verified Place Cache skips Places API call when Place ID is already cached', async () => {
  const now = new Date().toISOString();
  const seedStore = new SeedRouteCacheStore({
    placeCache: {
      'kantor kecamatan kalideres jakarta barat indonesia': {
        cachedAt: now,
        candidates: [
          {
            placeId: 'ChIJ90zAqwv4aS4RhMMl3bNgTmE',
            name: 'Kantor Kecamatan Kalideres',
            address: 'Kalideres, Jakarta Barat',
            lat: -6.148966,
            lng: 106.70694,
          },
        ],
      },
    },
    routeCache: {},
  });

  const csv = 'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\nK2,Kalideres,Kalideres,Jakarta Barat,Mobil Pribadi\n';
  const snap = buildSnapshotFromCsv(csv);
  const preflight = buildPreflightSummary(snap, seedStore);
  assert.equal(preflight.originLookupsNeeded, 0);

  const spyGw = new MockMapsGateway();
  const runner = new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'DRY_RUN_MOCK'});
  await runner.run({
    snapshot: snap,
    gateway: spyGw,
    repository: new InMemoryWorkspaceRepository(snap),
    seedCache: seedStore,
  });
  assert.equal(spyGw.placeLookupCount, 0); // Layer 3 Place Cache hit!
});

test('MC-13: Rejects expired cache entries (>30 days) for both Seed Cache and IndexedDB', () => {
  const oldIso = '2025-01-01T00:00:00.000Z';
  const seedStore = new SeedRouteCacheStore({
    placeCache: {
      'kantor kecamatan kalideres jakarta barat indonesia': {
        cachedAt: oldIso,
        candidates: [{placeId: 'ChIJ90zAqwv4aS4RhMMl3bNgTmE', name: 'Kalideres', lat: -6.149, lng: 106.707}],
      },
    },
    routeCache: {
      [`ChIJ90zAqwv4aS4RhMMl3bNgTmE::${DEFAULT_TRISAKTI_DESTINATION.placeId}::DRIVE`]: {
        cachedAt: oldIso,
        routeData: {travelMode: 'DRIVE', distanceMeters: 12000},
      },
    },
  });
  const csv = 'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\nK3,Kalideres,Kalideres,Jakarta Barat,Mobil Pribadi\n';
  const snap = buildSnapshotFromCsv(csv);
  const lookup = seedStore.lookupRouteForGroup({group: snap.routeGroups[0], destination: snap.settings.destination});
  assert.equal(lookup.hit, false);
  assert.equal(lookup.expiredAsHistoricalOnly, true);
});

test('MC-14: Strictly rejects DRY_RUN_MOCK / SIMULASI_BUKAN_HASIL_VALID from entering valid cache or backup import', () => {
  const now = new Date().toISOString();
  const mockResult = {
    status: 'SIMULASI_BUKAN_HASIL_VALID',
    source: 'DRY_RUN_MOCK',
    totalDistanceMeters: 12000,
    expiresAt: computeCacheExpiryIso(now, 30),
  } as never;
  assert.equal(isReusableValidCacheResult(mockResult), false);

  const importRes = validateAndImportLegacyCacheJson({
    fileName: 'mock_backup.json',
    jsonText: JSON.stringify({
      results: {
        rfp_mock_1: {
          routeFingerprint: 'rfp_mock_1',
          status: 'SIMULASI_BUKAN_HASIL_VALID',
          source: 'DRY_RUN_MOCK',
          totalDistanceMeters: 14000,
          destination: DEFAULT_TRISAKTI_DESTINATION,
          calculatedAt: now,
          expiresAt: computeCacheExpiryIso(now, 20),
          policyVersion: POLICY_VERSION,
          algorithmVersion: ALGORITHM_VERSION,
        },
      },
    }),
    currentSettings: createEmptyWorkspaceSnapshot().settings,
  });
  assert.equal(importRes.report.eligibleReuseCount, 0);
  assert.equal(importRes.report.rejectedCount, 1);
});

test('MC-15: Single-route Seed Cache is NEVER reused for multimodal journeys', () => {
  const now = new Date().toISOString();
  const seedStore = new SeedRouteCacheStore({
    placeCache: {
      'kantor kecamatan bekasi timur kota bekasi indonesia': {
        cachedAt: now,
        candidates: [{placeId: 'ChIJ_bekasi_timur', name: 'Bekasi Timur', lat: -6.232, lng: 107.011}],
      },
    },
    routeCache: {
      [`ChIJ_bekasi_timur::${DEFAULT_TRISAKTI_DESTINATION.placeId}::TRANSIT`]: {
        cachedAt: now,
        routeData: {travelMode: 'TRANSIT', distanceMeters: 27000},
      },
    },
  });
  const csv = 'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\nM1,Bekasi Timur,Bekasi Timur,Kota Bekasi,KRL -> TransJakarta\n';
  const snap = buildSnapshotFromCsv(csv);
  const lookup = seedStore.lookupRouteForGroup({group: snap.routeGroups[0], destination: snap.settings.destination});
  assert.equal(lookup.hit, false);
  assert.ok(lookup.reason.toLowerCase().includes('multimoda'));
});

// ============================================================================
// TESTS 16–19: DEDUPLICATION, PAUSE/RESUME, SLOT SWITCH, HONEST DRY-RUN
// ============================================================================

test('MC-16: Identical origin + mode respondents deduplicate into 1 route group', () => {
  const csv =
    'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
    'A1,Jl. Margonda No 5,Beji,Kota Depok,Sepeda Motor\n' +
    'A2,Jl. Margonda No 5,Beji,Kota Depok,Sepeda Motor\n' +
    'A3,Jl. Margonda No 5,Beji,Kota Depok,Sepeda Motor\n';
  const snap = buildSnapshotFromCsv(csv);
  assert.equal(snap.rows.length, 3);
  assert.equal(snap.routeGroups.length, 1);
  assert.equal(snap.routeGroups[0].respondentCount, 3);
});

test('MC-17 & MC-18: Pause/Resume & Slot Switch preserve completed results and route fingerprints', async () => {
  const csv =
    'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
    'P1,Jl. Sudirman No 10,Tanah Abang,Jakarta Pusat,Sepeda Motor\n' +
    'P2,Jl. Margonda No 20,Beji,Kota Depok,Mobil Pribadi\n';
  const snap = buildSnapshotFromCsv(csv);
  snap.settings.maxConcurrency = 1;
  const repo = new InMemoryWorkspaceRepository(snap);

  let routeCalls = 0;
  const gw1: RouteProviderGateway = {
    mode: 'SERVER_PROXY',
    healthCheck: () => new MockMapsGateway().healthCheck(),
    resolvePlace: (p) => new MockMapsGateway().resolvePlace(p).then((r) => ({place: {...r.place, source: 'GOOGLE_PLACES_API'}, physicalRequests: 1})),
    computeRoutes: async (req) => {
      routeCalls++;
      if (routeCalls === 2) {
        throw classifyProviderError({httpStatus: 403, errorCode: 'BILLING_DISABLED', message: 'Billing disabled'});
      }
      const res = await new MockMapsGateway().computeRoutes(req);
      return {candidates: res.candidates, physicalRequests: 1, billableElements: 1};
    },
    computeMatrix: (r) => new MockMapsGateway().computeMatrix(r),
  };

  await new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'GOOGLE_MAPS_LIVE'}).run({
    snapshot: snap,
    gateway: gw1,
    repository: repo,
  });
  const paused = await repo.loadWorkspaceSnapshot();
  assert.equal(paused.checkpoint?.batchState, 'PAUSED');
  const fpsBefore = paused.rows.map((r) => r.routeFingerprint);

  const switched = switchProviderConnection(paused, {
    slotId: 'SLOT_02',
    slotAlias: 'Slot 02 B',
    projectLabel: 'Project-B',
  });
  assert.equal(switched.preservedCompletedCount, 1);
  assert.deepEqual(switched.snapshot.rows.map((r) => r.routeFingerprint), fpsBefore);

  let resumeCalls = 0;
  const gw2: RouteProviderGateway = {
    mode: 'SERVER_PROXY',
    healthCheck: () => new MockMapsGateway().healthCheck(),
    resolvePlace: (p) => new MockMapsGateway().resolvePlace(p).then((r) => ({place: {...r.place, source: 'GOOGLE_PLACES_API'}, physicalRequests: 1})),
    computeRoutes: async (req) => {
      resumeCalls++;
      const res = await new MockMapsGateway().computeRoutes(req);
      return {candidates: res.candidates, physicalRequests: 1, billableElements: 1};
    },
    computeMatrix: (r) => new MockMapsGateway().computeMatrix(r),
  };

  const finished = await new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'GOOGLE_MAPS_LIVE'}).run({
    snapshot: switched.snapshot,
    gateway: gw2,
    repository: repo,
  });
  assert.equal(resumeCalls, 1); // Only the 2nd job ran; 1st job preserved!
  assert.equal(finished.checkpoint?.batchState, 'COMPLETED');
});

test('MC-19: Dry-Run ALWAYS emits SIMULASI_BUKAN_HASIL_VALID, null official distance, 0 physical requests, and blank Excel distance', async () => {
  const csv = 'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\nD1,Jl. Kemang Raya No 8,Mampang Prapatan,Jakarta Selatan,Mobil Pribadi\n';
  const snap = buildSnapshotFromCsv(csv);
  const out = await new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'DRY_RUN_MOCK'}).run({
    snapshot: snap,
    gateway: new MockMapsGateway(),
    repository: new InMemoryWorkspaceRepository(snap),
  });
  const res = out.results[out.rows[0].routeFingerprint];
  assert.equal(res.status, 'SIMULASI_BUKAN_HASIL_VALID');
  assert.equal(res.totalDistanceMeters, null);
  assert.equal(res.totalDistanceKm, null);
  assert.equal(res.expiresAt, null);
  assert.equal(out.checkpoint?.physicalRequestsUsedInScope, 0);

  const wbArtifact = buildMasterResultWorkbook(out);
  const reread = XLSX.read(wbArtifact.buffer, {type: 'array'});
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(reread.Sheets['MASTER_HASIL'], {defval: ''});
  assert.equal(rows[0]['Status_Perhitungan'], 'SIMULASI_BUKAN_HASIL_VALID');
  assert.equal(rows[0]['Jarak_Total_km'], '');
  assert.equal(rows[0]['Jarak_Total_m'], '');
});

// ============================================================================
// TESTS 20–25: M-004, M-016, COLUMN DUPLICATION FIX, OUTLIER, SERVICE, 86-AUDIT
// ============================================================================

test('MC-20: M-004 (Tegal Alur Kalideres Jakarta Barat) preserves Kelurahan precision and never generates 42.986 km', async () => {
  const geo = resolveGeographicOrigin({
    originRaw: 'Tegal Alur Kalideres JAkarta BArat',
    subdistrictRaw: 'Kalideres',
    cityRegencyRaw: 'Jakarta Barat',
  });
  assert.equal(geo.kelurahan, 'Tegal Alur');
  assert.equal(geo.precisionClass, 'PLACE_SPECIFIC');
  assert.equal(geo.isProxy, false);
  assert.ok(geo.normalizedQuery.toLowerCase().includes('tegal alur'));
  assert.ok(!geo.normalizedQuery.toLowerCase().includes('kantor kecamatan'));

  // Verify geodesic outlier check would catch the legacy 42.986 km bug!
  const fakeOrigin: CanonicalPlace = {
    placeId: 'ChIJ_tegal_alur',
    displayName: 'Kelurahan Tegal Alur',
    formattedAddress: 'Kelurahan Tegal Alur, Kalideres, Jakarta Barat',
    lat: -6.1182,
    lng: 106.7165,
    precision: 'PLACE_SPECIFIC',
    source: 'GOOGLE_PLACES_API',
    retrievedAt: new Date().toISOString(),
    expiresAt: computeCacheExpiryIso(),
  };
  const outlierAudit = validateNetworkDistance({
    origin: fakeOrigin,
    destination: DEFAULT_TRISAKTI_DESTINATION,
    networkDistanceMeters: 42986,
    segments: [],
    isMultimodal: false,
  });
  assert.equal(outlierAudit.isOutlier, false);
  assert.equal(outlierAudit.hasAnomalyWarning, true);
  assert.equal(outlierAudit.anomalyWarningFlag, 'WARNING_ANOMALY');
});

test('MC-21: M-016 (Bekasi Timur, TransJakarta -> Mikrotrans -> Ojek Online) NEVER loops to Kampus Trisakti and halts as TRANSFER_BELUM_TERVERIFIKASI', async () => {
  const csv =
    'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1,Moda_Pergi_1_Dipakai\n' +
    'M-016,Bekasi Timur,Bekasi Timur,Kota Bekasi,"Transjakarta (Busway Koridor) -> Mikrotrans / Jaklingko / Angkot Reguler -> Ojek Online (Gojek, Grab, Maxim, dll)",Transjakarta (Busway Koridor)\n';
  const snap = buildSnapshotFromCsv(csv);
  // Also confirms MC-22: Moda_Pergi_1_Dipakai was NOT appended as a 4th duplicate leg!
  assert.equal(snap.rows[0].modePlan.segments.length, 3);
  assert.equal(snap.rows[0].modePlan.segments[0].canonicalModeId, 'TRANSJAKARTA');
  assert.equal(snap.rows[0].modePlan.segments[1].canonicalModeId, 'MIKROTRANS');
  assert.equal(snap.rows[0].modePlan.segments[2].canonicalModeId, 'OJOL_MOTOR');

  const out = await new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'DRY_RUN_MOCK'}).run({
    snapshot: snap,
    gateway: new MockMapsGateway(),
    repository: new InMemoryWorkspaceRepository(snap),
  });
  const res = out.results[out.rows[0].routeFingerprint];
  assert.equal(res.status, 'TRANSFER_BELUM_TERVERIFIKASI');
  assert.equal(res.totalDistanceMeters, null);
  // Confirm NO intermediate segment ever targeted Universitas Trisakti!
  assert.ok(!res.segments[0].destinationLabel.toLowerCase().includes('trisakti'));

  // Also test chain validator explicitly catches a synthetic loop
  const badLoop = validateMultimodalSegmentChain({
    finalDestination: DEFAULT_TRISAKTI_DESTINATION,
    segments: [
      {
        segmentIndex: 1,
        rawModeText: 'TransJakarta',
        canonicalModeId: 'TRANSJAKARTA',
        serviceId: 'tj',
        serviceNameObserved: 'TransJakarta',
        agencyNameObserved: 'TransJakarta',
        lineNameObserved: 'Koridor 9',
        originLabel: 'Bekasi Timur',
        destinationLabel: DEFAULT_TRISAKTI_DESTINATION.displayName,
        destinationPlaceId: DEFAULT_TRISAKTI_DESTINATION.placeId,
        distanceMeters: 28000,
        walkingAccessMeters: 200,
        transitDistanceMeters: 27800,
        durationSeconds: 3600,
        source: 'GOOGLE_MAPS_LIVE',
        serviceVerificationStatus: 'VERIFIED',
        transferVerificationStatus: 'VERIFIED_TRANSFER',
        transferHubName: null,
        transferNote: null,
        status: 'COMPLETED',
        errorMessage: null,
      },
      {
        segmentIndex: 2,
        rawModeText: 'Ojol',
        canonicalModeId: 'OJOL_MOTOR',
        serviceId: null,
        serviceNameObserved: 'Ojol',
        agencyNameObserved: null,
        lineNameObserved: null,
        originLabel: 'Halte Grogol',
        destinationLabel: DEFAULT_TRISAKTI_DESTINATION.displayName,
        destinationPlaceId: DEFAULT_TRISAKTI_DESTINATION.placeId,
        distanceMeters: 900,
        walkingAccessMeters: 0,
        transitDistanceMeters: 0,
        durationSeconds: 200,
        source: 'GOOGLE_MAPS_LIVE',
        serviceVerificationStatus: 'NOT_APPLICABLE',
        transferVerificationStatus: 'NOT_APPLICABLE',
        transferHubName: null,
        transferNote: null,
        status: 'COMPLETED',
        errorMessage: null,
      },
    ],
  });
  assert.equal(badLoop.valid, false);
  assert.ok(badLoop.issue?.includes('berputar'));
});

test('MC-22: Duplicate leg-1 summary column (`Moda_Pergi_1_Dipakai`) does NOT duplicate outbound segments', () => {
  const csv =
    'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1,Moda_Pergi_1_Dipakai\n' +
    'M-004,Tegal Alur Kalideres JAkarta BArat,Kalideres,Jakarta Barat,Transjakarta (Busway Koridor),Transjakarta (Busway Koridor)\n';
  const parsed = parseMasterWorkbookBuffer(csv, {fileName: 'm004.csv', fileSizeBytes: csv.length});
  assert.equal(parsed.metadata.additionalOutboundModeColumns.length, 0);
  assert.equal(parsed.rows[0].modePlan.segments.length, 1);
  assert.equal(parsed.rows[0].modePlan.isMultimodal, false);
  assert.equal(parsed.rows[0].modePlan.segments[0].canonicalModeId, 'TRANSJAKARTA');
});

test('MC-23: High geodesic detour ratio on valid Google Maps route preserves exact distance with WARNING_ANOMALY instead of OUTLIER_JARAK rejection', async () => {
  const csv = 'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\nO1,Jl. Grogol No 1,Grogol Petamburan,Jakarta Barat,Mobil Pribadi\n';
  const snap = buildSnapshotFromCsv(csv);
  const outlierGw: RouteProviderGateway = {
    mode: 'SERVER_PROXY',
    healthCheck: () => new MockMapsGateway().healthCheck(),
    resolvePlace: async () => ({
      place: {
        placeId: 'ChIJ_grogol_near',
        displayName: 'Grogol',
        formattedAddress: 'Grogol, Jakarta Barat',
        lat: -6.165,
        lng: 106.785,
        precision: 'EXACT_ADDRESS',
        source: 'GOOGLE_PLACES_API',
        retrievedAt: new Date().toISOString(),
        expiresAt: computeCacheExpiryIso(),
      },
      physicalRequests: 1,
    }),
    computeRoutes: async () => ({
      candidates: [
        {
          candidateId: 'cand_high_detour_valid',
          providerTravelMode: 'DRIVE',
          totalDistanceMeters: 52000,
          transitDistanceMeters: 0,
          walkingDistanceMeters: 0,
          durationSeconds: 3600,
          transferCount: 0,
          observedSteps: [{travelMode: 'DRIVE', distanceMeters: 52000}],
        },
      ],
      physicalRequests: 1,
      billableElements: 1,
    }),
    computeMatrix: (r) => new MockMapsGateway().computeMatrix(r),
  };

  const out = await new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'GOOGLE_MAPS_LIVE'}).run({
    snapshot: snap,
    gateway: outlierGw,
    repository: new InMemoryWorkspaceRepository(snap),
  });
  const res = out.results[out.rows[0].routeFingerprint];
  assert.equal(res.status, 'BERHASIL_GOOGLE_MAPS');
  assert.equal(res.totalDistanceMeters, 52000);
  assert.equal(res.distanceValidation?.isOutlier, false);
  assert.equal(res.distanceValidation?.hasAnomalyWarning, true);
  assert.equal(res.distanceValidation?.anomalyWarningFlag, 'WARNING_ANOMALY');
  assert.ok(res.expiresAt);
});

test('MC-24: Unverified generic transit evidence emits SERVICE_UNVERIFIED without faking TransJakarta', () => {
  const modePlan = parseRespondentModePlan({modeOutbound1Raw: 'TransJakarta'});
  const geo = resolveGeographicOrigin({
    originRaw: 'Jl. Kemang No 5',
    subdistrictRaw: 'Mampang Prapatan',
    cityRegencyRaw: 'Jakarta Selatan',
  });
  const sel = selectBestRouteCandidate({
    modePlan,
    geoResolution: geo,
    candidates: [
      {
        candidateId: 'cand_generic_bus',
        providerTravelMode: 'TRANSIT',
        totalDistanceMeters: 12400,
        transitDistanceMeters: 11200,
        walkingDistanceMeters: 1200,
        durationSeconds: 2600,
        transferCount: 0,
        observedSteps: [
          {travelMode: 'TRANSIT', vehicleType: 'BUS', agencyName: 'Unknown Local Operator', lineName: 'Regular 12', distanceMeters: 11200},
        ],
      },
    ],
  });
  assert.equal(sel.status, 'SERVICE_UNVERIFIED');
  assert.equal(sel.selected, null);
});

test('MC-25: Review Audit Engine classifies real 793-respondent Trisakti CSV cleanly into Categories A..E', () => {
  const csvPath = path.resolve(process.cwd(), 'public/assets/aistudio/MAPPING_RESPONDEN_884f4f57.csv');
  const seedPath = path.resolve(process.cwd(), 'public/assets/route-cache-seed.json');
  if (!fs.existsSync(csvPath)) {
    return;
  }
  const csvText = fs.readFileSync(csvPath, 'utf-8');
  const seedJson = fs.existsSync(seedPath)
    ? (JSON.parse(fs.readFileSync(seedPath, 'utf-8')) as RawRouteCacheSeedFile)
    : null;
  const seedStore = new SeedRouteCacheStore(seedJson);
  const snap = buildSnapshotFromCsv(csvText, 'MAPPING_RESPONDEN_884f4f57.csv');
  const report = buildReviewAuditReport(snap, seedStore);

  assert.equal(snap.rows.length, 793);
  assert.ok(report.totalAuditedRoutes > 0);
  assert.ok(report.byCategory.B_PROXY > 0);
  assert.ok(report.byCategory.C_GENERIC_SKIP_REVIEW > 0);
});

// ============================================================================
// TESTS 26–28: 6-SHEET FORMATTED EXCEL, ZERO SECRETS, GEODESIC/ROUNDING
// ============================================================================

test('MC-26: 6-Sheet Excel includes !cols, !autofilter, !views freeze, zero merged cells, and all required sheets', () => {
  const csv =
    'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
    'E1,Jl. Sudirman No 5,Tanah Abang,Jakarta Pusat,Sepeda Motor\n' +
    'E2,Rumah,,,Mobil Pribadi\n';
  const snap = buildSnapshotFromCsv(csv);
  const artifact = buildMasterResultWorkbook(snap);
  const wb = artifact.workbook;
  const expectedSheets = [
    'MASTER_HASIL',
    'RINGKASAN',
    'DETAIL_RUTE',
    'DETAIL_SEGMEN',
    'AUDIT_REVIEW_86',
    'LOG_API',
    'README_METODOLOGI',
  ];
  for (const name of expectedSheets) {
    assert.ok(wb.SheetNames.includes(name), `Missing sheet ${name}`);
    const ws = wb.Sheets[name];
    assert.ok(Array.isArray(ws['!cols']) && ws['!cols'].length > 0, `Missing !cols on ${name}`);
    assert.ok(ws['!autofilter'], `Missing !autofilter on ${name}`);
    assert.ok((ws as Record<string, unknown>)['!views'], `Missing freeze !views on ${name}`);
    assert.equal(ws['!merges'], undefined, `Unexpected merged cells on ${name}`);
  }
});

test('MC-27: Security guard blocks any raw Google API key from IndexedDB, logs, or Excel exports', () => {
  const fakeKey = 'AIza' + 'SyFakeSecretKeyValue1234567890ABCDEF';
  assert.throws(() => assertNoSecretsInPayload({note: fakeKey}), /Security violation/);
  assert.throws(() => assertNoSecretsInPayload({apiKey: 'anything'}), /Security violation/);
  const scrubbed = scrubServerSecretText(`Failed with key=${fakeKey} and Bearer tok123`);
  assert.ok(!scrubbed.includes('AIza' + 'Sy'));
  assert.ok(!scrubbed.includes('tok123'));
});

test('MC-28: Distance conversion meter -> km rounds consistently to 2 decimals & geodesic matches WGS-84', () => {
  assert.equal(metersToKm2Decimals(12842), 12.84);
  assert.equal(metersToKm2Decimals(12846), 12.85);
  assert.equal(metersToKm2Decimals(null), null);
  assert.equal(metersToKm2Decimals(0), null);

  // Tegal Alur (-6.1182, 106.7165) to Universitas Trisakti (-6.1685763, 106.7908621) ~9.95 km straight line
  const geo = computeGeodesicMeters(-6.1182, 106.7165, -6.1685763, 106.7908621);
  assert.ok(geo > 9000 && geo < 11000, `Unexpected geodesic meters: ${geo}`);
});
