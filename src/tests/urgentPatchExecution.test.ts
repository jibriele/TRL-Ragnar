import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {createApp} from '../../server';
import {
  BatchJobRunner,
  computeDashboardProgressSummary,
  rebuildQueueAndCheckpoint,
} from '../automation/jobScheduler';
import type {PersistedWorkspaceSnapshot} from '../domain/types';
import {resolveRowExportOutput} from '../exporters/masterExporter';
import {parseMasterWorkbookBuffer} from '../importers/masterImporter';
import {
  DEFAULT_TRISAKTI_DESTINATION,
  MockMapsGateway,
  ServerProxyMapsGateway,
  computeCacheExpiryIso,
  type RouteProviderGateway,
} from '../provider/googleMapsGateway';
import {validateNetworkDistance} from '../routing/distanceValidation';
import {buildRouteGroupsFromRows} from '../routing/routeGrouping';
import {InMemoryTestSecretStore} from '../server/secretManagerStore';
import {BackendSlotManager} from '../server/slotManager';
import {createEmptyWorkspaceSnapshot, InMemoryWorkspaceRepository} from '../storage/indexedDbRepository';
import {SeedRouteCacheStore, type RawRouteCacheSeedFile} from '../storage/seedCacheService';

function buildSnapshotFromCsv(csvText: string): PersistedWorkspaceSnapshot {
  const base = createEmptyWorkspaceSnapshot();
  const buf = Buffer.from(csvText, 'utf8');
  const parsed = parseMasterWorkbookBuffer(buf, {
    fileName: 'urgent-patch.csv',
    fileSizeBytes: buf.byteLength,
  });
  const grouped = buildRouteGroupsFromRows({
    rows: parsed.rows,
    destination: base.settings.destination,
    departureProfile: base.settings.departureProfile,
    policy: base.settings.policy,
  });
  return rebuildQueueAndCheckpoint({
    ...base,
    metadata: parsed.metadata,
    rows: grouped.rows,
    routeGroups: grouped.routeGroups,
  });
}

test('TEST 1 (M-011): Grogol Petamburan TWO_WHEELER 5.63 km / 1.33 km (4.22x) completes as COMPLETED_VALID (and proxy variant COMPLETED_PROXY_ESTIMATE) with WARNING_ANOMALY', async () => {
  const csv =
    'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
    'M-011,Jl. Tanjung Duren Raya No. 10,Grogol Petamburan,Jakarta Barat,Sepeda Motor\n' +
    'M-011-PROXY,Kantor Kecamatan Grogol Petamburan,Grogol Petamburan,Jakarta Barat,Sepeda Motor\n';
  const snap = buildSnapshotFromCsv(csv);

  const gw: RouteProviderGateway = {
    mode: 'SERVER_PROXY',
    healthCheck: () => new MockMapsGateway().healthCheck(),
    resolvePlace: async (req) => ({
      place: {
        placeId: `ChIJ_m011_${req.query.slice(0, 8)}`,
        displayName: req.query,
        formattedAddress: 'Jl. Tanjung Duren Raya, Grogol Petamburan, Jakarta Barat',
        lat: -6.1805,
        lng: 106.7905,
        precision: req.expectedPrecision,
        source: 'GOOGLE_PLACES_API',
        retrievedAt: new Date().toISOString(),
        expiresAt: computeCacheExpiryIso(),
      },
      physicalRequests: 1,
    }),
    computeRoutes: async () => ({
      candidates: [
        {
          candidateId: 'cand_m011_motor',
          providerTravelMode: 'TWO_WHEELER',
          totalDistanceMeters: 5631,
          transitDistanceMeters: 0,
          walkingDistanceMeters: 0,
          durationSeconds: 780,
          transferCount: 0,
          observedSteps: [{travelMode: 'TWO_WHEELER', distanceMeters: 5631}],
        },
      ],
      physicalRequests: 1,
      billableElements: 1,
    }),
    computeMatrix: (r) => new MockMapsGateway().computeMatrix(r),
  };

  const out = await new BatchJobRunner({
    baseBackoffMs: 0,
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
  }).run({
    snapshot: snap,
    gateway: gw,
    repository: new InMemoryWorkspaceRepository(snap),
  });

  const rowExact = out.rows[0];
  const resExact = out.results[rowExact.routeFingerprint];
  assert.equal(resExact.status, 'BERHASIL_GOOGLE_MAPS');
  assert.equal(resExact.totalDistanceMeters, 5631);
  assert.equal(resExact.distanceValidation?.isOutlier, false);
  assert.equal(resExact.distanceValidation?.hasAnomalyWarning, true);
  assert.equal(resExact.distanceValidation?.anomalyWarningFlag, 'WARNING_ANOMALY');
  assert.equal(out.checkpoint?.queueCounts?.COMPLETED_VALID, 1);

  const rowProxy = out.rows[1];
  const resProxy = out.results[rowProxy.routeFingerprint];
  assert.equal(resProxy.status, 'BERHASIL_DENGAN_PROKSI');
  assert.equal(resProxy.totalDistanceMeters, 5631);
  assert.equal(resProxy.distanceValidation?.isOutlier, false);
  assert.equal(resProxy.distanceValidation?.hasAnomalyWarning, true);
  assert.equal(out.checkpoint?.queueCounts?.COMPLETED_PROXY_ESTIMATE, 1);

  const exported = resolveRowExportOutput({
    row: rowExact,
    group: out.routeGroups[0],
    result: resExact,
    job: out.jobs[rowExact.routeGroupId],
  });
  assert.equal(exported.queueStatus, 'COMPLETED_VALID');
  assert.equal(exported.outputFields.Jarak_Total_km, 5.63);
  assert.ok(String(exported.outputFields.Catatan_Validasi).includes('WARNING_ANOMALY'));
});

test('TEST 2 (M-018): Jelambar Sepeda Motor candidates 4.04 km & 4.14 km (geodesic ~1.07 km) picks 4.04 km as COMPLETED_VALID + WARNING_ANOMALY', async () => {
  const csv =
    'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
    'M-018,Jelambar Jakarta Barat,Grogol Petamburan,Jakarta Barat,Sepeda Motor\n';
  const snap = buildSnapshotFromCsv(csv);

  const gw: RouteProviderGateway = {
    mode: 'SERVER_PROXY',
    healthCheck: () => new MockMapsGateway().healthCheck(),
    resolvePlace: async () => ({
      place: {
        placeId: 'ChIJ_jelambar_origin',
        displayName: 'Jelambar Utama 3, Jelambar, Grogol Petamburan, Jakarta Barat',
        formattedAddress: 'Jl. Jelambar Utama 3, Grogol Petamburan, Jakarta Barat',
        lat: -6.162,
        lng: 106.784,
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
          candidateId: 'cand_m018_4140',
          providerTravelMode: 'TWO_WHEELER',
          totalDistanceMeters: 4140,
          transitDistanceMeters: 0,
          walkingDistanceMeters: 0,
          durationSeconds: 640,
          transferCount: 0,
          observedSteps: [{travelMode: 'TWO_WHEELER', distanceMeters: 4140}],
        },
        {
          candidateId: 'cand_m018_4040',
          providerTravelMode: 'TWO_WHEELER',
          totalDistanceMeters: 4040,
          transitDistanceMeters: 0,
          walkingDistanceMeters: 0,
          durationSeconds: 610,
          transferCount: 0,
          observedSteps: [{travelMode: 'TWO_WHEELER', distanceMeters: 4040}],
        },
      ],
      physicalRequests: 1,
      billableElements: 1,
    }),
    computeMatrix: (r) => new MockMapsGateway().computeMatrix(r),
  };

  const out = await new BatchJobRunner({
    baseBackoffMs: 0,
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
  }).run({
    snapshot: snap,
    gateway: gw,
    repository: new InMemoryWorkspaceRepository(snap),
  });

  const row = out.rows[0];
  const res = out.results[row.routeFingerprint];
  assert.equal(res.status, 'BERHASIL_GOOGLE_MAPS');
  assert.equal(res.totalDistanceMeters, 4040);
  assert.equal(res.selectionAudit?.selectedCandidateId, 'cand_m018_4040');
  assert.equal(res.distanceValidation?.isOutlier, false);
  assert.equal(res.distanceValidation?.hasAnomalyWarning, true);
  assert.equal(res.distanceValidation?.anomalyWarningFlag, 'WARNING_ANOMALY');

  const dv = validateNetworkDistance({
    origin: res.resolvedOrigin!,
    destination: DEFAULT_TRISAKTI_DESTINATION,
    networkDistanceMeters: 4040,
    segments: res.segments,
    isMultimodal: false,
  });
  assert.equal(dv.isOutlier, false);
  assert.equal(dv.hasAnomalyWarning, true);
});

test('TEST 3 (M-013): Kabupaten Tangerang CITY_PROXY + Transjakarta resolves from public seed cache (0 API call) and proxy fallback as BERHASIL_DENGAN_PROKSI', async () => {
  const csv =
    'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
    'M-013,,-,Kabupaten Tangerang,Transjakarta (Busway Koridor)\n';
  const snap = buildSnapshotFromCsv(csv);

  // 3A. Verify real public/assets/route-cache-seed.json hits Layer 1 with 0 API calls
  const seedPath = path.resolve(process.cwd(), 'public/assets/route-cache-seed.json');
  const rawSeed = JSON.parse(fs.readFileSync(seedPath, 'utf8')) as RawRouteCacheSeedFile;
  const seedStore = new SeedRouteCacheStore(rawSeed);
  const seedMatch = seedStore.lookupRouteForGroup({
    group: snap.routeGroups[0],
    destination: DEFAULT_TRISAKTI_DESTINATION,
  });
  assert.equal(seedMatch.hit, true);
  assert.equal(seedMatch.routeResult?.status, 'BERHASIL_DENGAN_PROKSI');
  assert.equal(seedMatch.routeResult?.totalDistanceMeters, 43893);

  const outFromSeed = await new BatchJobRunner({
    baseBackoffMs: 0,
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
  }).run({
    snapshot: snap,
    gateway: new MockMapsGateway(),
    seedCache: seedStore,
    repository: new InMemoryWorkspaceRepository(snap),
  });
  assert.equal(outFromSeed.checkpoint?.physicalRequestsUsedInScope, 0);
  assert.equal(outFromSeed.checkpoint?.queueCounts?.COMPLETED_PROXY_ESTIMATE, 1);

  // 3B. Verify without seed cache: proxy city transit resolves honestly as BERHASIL_DENGAN_PROKSI
  const outLiveProxy = await new BatchJobRunner({
    baseBackoffMs: 0,
    resultSourceMode: 'DRY_RUN_MOCK',
  }).run({
    snapshot: snap,
    gateway: new MockMapsGateway(),
    repository: new InMemoryWorkspaceRepository(snap),
  });
  const liveProxyRes = outLiveProxy.results[outLiveProxy.rows[0].routeFingerprint];
  assert.equal(liveProxyRes.status, 'BERHASIL_DENGAN_PROKSI');
  assert.ok((liveProxyRes.totalDistanceMeters || 0) > 10000);
});

test('TEST 4 (M-002 + PARTIAL_RESULT): Kabupaten Tangerang TWO_WHEELER -> KRL completes via verified KRL station as BERHASIL_DENGAN_PROKSI; downstream leg failure saves PARTIAL_RESULT', async () => {
  const csv =
    'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
    'M-002,,-,Kabupaten Tangerang,"Sepeda Motor Konvensional (BBM) -> KRL Commuter Line"\n';
  const snap = buildSnapshotFromCsv(csv);
  assert.equal(snap.routeGroups[0].isEligibleForApi, true);

  // 4A. Successful multimodal proxy routing through real Kabupaten Tangerang KRL station
  const mockBase = new MockMapsGateway();
  const liveProxyGw: RouteProviderGateway = {
    mode: 'SERVER_PROXY',
    healthCheck: () => mockBase.healthCheck(),
    resolvePlace: (p) =>
      mockBase.resolvePlace(p).then((r) => ({
        place: {...r.place, source: 'GOOGLE_PLACES_API'},
        physicalRequests: 1,
      })),
    computeRoutes: (r) => mockBase.computeRoutes(r),
    computeMatrix: (r) => mockBase.computeMatrix(r),
  };
  const mockOut = await new BatchJobRunner({
    baseBackoffMs: 0,
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
  }).run({
    snapshot: snap,
    gateway: liveProxyGw,
    repository: new InMemoryWorkspaceRepository(snap),
  });
  const m002Res = mockOut.results[mockOut.rows[0].routeFingerprint];
  assert.equal(m002Res.status, 'BERHASIL_DENGAN_PROKSI');
  assert.equal(m002Res.segments.length, 5);
  assert.equal(m002Res.segments[4].modeEvidence, 'INFERRED_LAST_MILE');
  assert.ok((m002Res.totalDistanceMeters || 0) > 20000);
  assert.equal(mockOut.checkpoint?.queueCounts?.COMPLETED_PROXY_ESTIMATE, 1);

  // 4B. Partial failure on Leg 2 (KRL fails after Leg 1 TWO_WHEELER succeeded) -> PARTIAL_RESULT
  let routeCall = 0;
  const mockHelper = new MockMapsGateway();
  const partialGw: RouteProviderGateway = {
    mode: 'SERVER_PROXY',
    healthCheck: () => mockHelper.healthCheck(),
    resolvePlace: (p) =>
      mockHelper.resolvePlace(p).then((r) => ({
        place: {...r.place, source: 'GOOGLE_PLACES_API'},
        physicalRequests: 1,
      })),
    computeRoutes: async () => {
      routeCall++;
      if (routeCall === 1) {
        return {
          candidates: [
            {
              candidateId: 'leg1_motor_ok',
              providerTravelMode: 'TWO_WHEELER',
              totalDistanceMeters: 5200,
              transitDistanceMeters: 0,
              walkingDistanceMeters: 0,
              durationSeconds: 700,
              transferCount: 0,
              observedSteps: [{travelMode: 'TWO_WHEELER', distanceMeters: 5200}],
            },
          ],
          physicalRequests: 1,
          billableElements: 1,
        };
      }
      return {
        candidates: [],
        physicalRequests: 1,
        billableElements: 1,
      };
    },
    computeMatrix: (r) => mockHelper.computeMatrix(r),
  };

  const partialOut = await new BatchJobRunner({
    baseBackoffMs: 0,
    maxRetries: 0,
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
  }).run({
    snapshot: buildSnapshotFromCsv(csv),
    gateway: partialGw,
    repository: new InMemoryWorkspaceRepository(snap),
  });
  const partialRes = partialOut.results[partialOut.rows[0].routeFingerprint];
  assert.equal(partialRes.status, 'PARTIAL_RESULT');
  assert.equal(partialRes.totalDistanceMeters, null);
  assert.equal(partialRes.segments.length, 2);
  assert.equal(partialRes.segments[0].status, 'COMPLETED');
  assert.equal(partialRes.segments[0].distanceMeters, 5200);
  assert.equal(partialRes.segments[1].status, 'INCOMPLETE');
  assert.equal(partialOut.checkpoint?.queueCounts?.PARTIAL_RESULT, 1);

  const exportedPartial = resolveRowExportOutput({
    row: partialOut.rows[0],
    group: partialOut.routeGroups[0],
    result: partialRes,
    job: partialOut.jobs[partialOut.rows[0].routeGroupId],
  });
  assert.equal(exportedPartial.outputFields.Status_Perhitungan, 'PARTIAL_RESULT');
  assert.equal(exportedPartial.outputFields.Jarak_Total_km, '');
  assert.equal(exportedPartial.queueStatus, 'PARTIAL_RESULT');
});

test('TEST 5 (793-Row Auto-Drain): Full dataset drains every eligible respondent in ONE execution while preserving pre-existing COMPLETED_VALID rows', async () => {
  const csvPath = path.resolve(process.cwd(), 'public/assets/aistudio/MAPPING_RESPONDEN_884f4f57.csv');
  const buf = fs.readFileSync(csvPath);
  const base = createEmptyWorkspaceSnapshot();
  const parsed = parseMasterWorkbookBuffer(buf, {
    fileName: 'MAPPING_RESPONDEN_884f4f57.csv',
    fileSizeBytes: buf.byteLength,
  });
  const grouped = buildRouteGroupsFromRows({
    rows: parsed.rows,
    destination: base.settings.destination,
    departureProfile: base.settings.departureProfile,
    policy: base.settings.policy,
  });

  // Pre-seed ~345 completed valid respondents by seeding route groups in ascending respondent-count order
  const preResults: PersistedWorkspaceSnapshot['results'] = {};
  const nowIso = new Date().toISOString();
  const expiresAt = computeCacheExpiryIso();
  let seededRespCount = 0;
  const eligibleGroups = grouped.routeGroups
    .filter((g) => g.isEligibleForApi)
    .sort((a, b) => a.respondentCount - b.respondentCount);
  for (const g of eligibleGroups) {
    if (seededRespCount >= 345) break;
    if (preResults[g.routeFingerprint]) continue;
    seededRespCount += g.respondentCount;
    preResults[g.routeFingerprint] = {
      routeGroupId: g.routeGroupId,
      routeFingerprint: g.routeFingerprint,
      status: g.geoResolution.isProxy ? 'BERHASIL_DENGAN_PROKSI' : 'BERHASIL_GOOGLE_MAPS',
      source: 'GOOGLE_MAPS_LIVE',
      resolvedOrigin: {
        placeId: `seed_${g.routeGroupId}`,
        displayName: g.geoResolution.normalizedQuery || g.routeGroupId,
        formattedAddress: g.geoResolution.normalizedQuery || g.routeGroupId,
        lat: -6.2,
        lng: 106.8,
        precision: g.geoResolution.precisionClass,
        source: 'GOOGLE_PLACES_API',
        retrievedAt: nowIso,
        expiresAt,
      },
      destination: base.settings.destination,
      totalDistanceMeters: 8500,
      totalDistanceKm: 8.5,
      transitDistanceMeters: 0,
      walkingDistanceMeters: 0,
      durationSecondsInfoOnly: 1200,
      segments: [],
      selectionAudit: null,
      calculatedAt: nowIso,
      expiresAt,
      policyVersion: base.settings.policy.policyVersion,
      algorithmVersion: 'v3.2.0',
      providerSchemaVersion: 'gmp-routes-v2-places-v1',
      cacheSchemaVersion: 'cache-v2',
      transitRegistryVersion: 'jabodetabek-transit-2026-12-02',
      departureProfileKey: g.departureProfileKey,
      humanReason: 'PRE_SEEDED_VALID_KEEP',
      notes: [],
    };
  }

  const preSeededFingerprints = Object.keys(preResults);
  const initial = rebuildQueueAndCheckpoint({
    ...base,
    metadata: parsed.metadata,
    rows: grouped.rows,
    routeGroups: grouped.routeGroups,
    results: {...preResults},
  });

  const dashBefore = computeDashboardProgressSummary(initial);
  assert.equal(dashBefore.totalRespondents, 793);
  assert.ok(dashBefore.modeClassifiedCount >= 700);
  assert.ok(dashBefore.completedOfficialTotalCount >= 345);
  assert.ok(dashBefore.remainingExecutableRespondents > 300);

  const mockBase = new MockMapsGateway();
  const liveMockGw: RouteProviderGateway = {
    mode: 'SERVER_PROXY',
    healthCheck: () => mockBase.healthCheck(),
    resolvePlace: (p) =>
      mockBase.resolvePlace(p).then((r) => ({
        place: {...r.place, source: 'GOOGLE_PLACES_API'},
        physicalRequests: 1,
      })),
    computeRoutes: (r) =>
      mockBase.computeRoutes(r).then((res) => ({
        ...res,
        candidates: res.candidates.map((c) => ({...c})),
      })),
    computeMatrix: (r) => mockBase.computeMatrix(r),
  };

  const finalSnap = await new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    baseBackoffMs: 0,
    batchSize: 25,
  }).run({
    snapshot: initial,
    gateway: liveMockGw,
    repository: new InMemoryWorkspaceRepository(initial),
  });

  const dashAfter = computeDashboardProgressSummary(finalSnap);
  assert.equal(finalSnap.checkpoint?.batchState, 'COMPLETED');
  assert.equal(dashAfter.remainingExecutableJobs, 0);
  assert.equal(dashAfter.remainingExecutableRespondents, 0);
  assert.equal(dashAfter.queueCounts.QUEUED, 0);
  assert.equal(dashAfter.queueCounts.ROUTE_READY, 0);
  assert.equal(dashAfter.queueCounts.MODE_CLASSIFIED, 0);
  assert.ok(dashAfter.completedOfficialTotalCount > dashBefore.completedOfficialTotalCount);

  assert.ok(preSeededFingerprints.length > 0);
  for (const fp of preSeededFingerprints) {
    assert.equal(finalSnap.results[fp].humanReason, 'PRE_SEEDED_VALID_KEEP');
  }
});

test('TEST 6 (Quota & Rate-Limit Auto Slot Failover via Real Express Server Proxy)', async () => {
  const secretStore = new InMemoryTestSecretStore({ready: true});
  const keySlot1 = ['AI', 'za', 'SyQuotaExceededPrimaryKey00000001'].join('');
  const keySlot2 = ['AI', 'za', 'SyQuotaStandbyBackupKey000000002'].join('');

  const mockGoogleFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = (init?.headers || {}) as Record<string, string>;
    const key = headers['X-Goog-Api-Key'] || headers['x-goog-api-key'] || '';

    if (url.includes('places.googleapis.com')) {
      const bodyObj = JSON.parse(String(init?.body || '{}')) as {textQuery?: string};
      return new Response(
        JSON.stringify({
          places: [
            {
              id: `ChIJ_mock_${(bodyObj.textQuery || 'orig').slice(0, 12).replace(/[^a-zA-Z0-9]/g, '')}`,
              displayName: {text: bodyObj.textQuery || 'Lokasi'},
              formattedAddress: bodyObj.textQuery || 'Jakarta Barat',
              location: {latitude: -6.178, longitude: 106.78},
            },
          ],
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}}
      );
    }

    if (key === keySlot1) {
      return new Response(
        JSON.stringify({
          error: {
            code: 429,
            message: 'Quota exceeded for quota metric',
            status: 'RESOURCE_EXHAUSTED',
          },
        }),
        {status: 429, headers: {'Content-Type': 'application/json'}}
      );
    }

    return new Response(
      JSON.stringify({
        routes: [
          {
            distanceMeters: 6250,
            duration: '900s',
            legs: [
              {
                distanceMeters: 6250,
                duration: '900s',
                steps: [{travelMode: 'TWO_WHEELER', distanceMeters: 6250}],
              },
            ],
          },
        ],
      }),
      {status: 200, headers: {'Content-Type': 'application/json'}}
    );
  }) as typeof fetch;

  const slotManager = new BackendSlotManager({
    env: {},
    secretStore,
    fetchImpl: mockGoogleFetch,
  });

  await slotManager.saveSlotApiKey('SLOT_01', {
    apiKey: keySlot1,
    alias: 'Primary Quota Project',
    projectLabel: 'trisakti-proj-01',
    priority: 1,
  });
  await slotManager.saveSlotApiKey('SLOT_02', {
    apiKey: keySlot2,
    alias: 'Standby Backup Project',
    projectLabel: 'trisakti-proj-02',
    priority: 2,
  });

  await slotManager.testSlotConnection('SLOT_01');
  await slotManager.testSlotConnection('SLOT_02');

  const app = await createApp(slotManager, {skipVite: true});
  const server = await new Promise<{baseUrl: string; close: () => Promise<void>}>((resolve) => {
    const s = http.createServer(app);
    s.listen(0, '127.0.0.1', () => {
      const addr = s.address();
      if (!addr || typeof addr === 'string') throw new Error('bad addr');
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((done) => s.close(() => done())),
      });
    });
  });

  try {
    const csv =
      'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
      'R-F1,Jl. Panjang No 1,Kebon Jeruk,Jakarta Barat,Sepeda Motor\n' +
      'R-F2,Jl. Kemanggisan No 2,Palmerah,Jakarta Barat,Mobil Pribadi\n';
    const snap = buildSnapshotFromCsv(csv);
    const proxyGw = new ServerProxyMapsGateway(server.baseUrl);

    const failEvents: Array<{fromSlotId: string; toSlotId: string; category: string}> = [];
    const finalSnap = await new BatchJobRunner({
      resultSourceMode: 'GOOGLE_MAPS_LIVE',
      baseBackoffMs: 0,
      maxRetries: 1,
    }).run({
      snapshot: snap,
      gateway: proxyGw,
      repository: new InMemoryWorkspaceRepository(snap),
      callbacks: {
        onSlotFailoverSwitched: (ev) => failEvents.push(ev),
      },
    });

    assert.equal(finalSnap.checkpoint?.batchState, 'COMPLETED');
    assert.equal(finalSnap.checkpoint?.pendingJobs, 0);
    assert.equal(finalSnap.settings.activeSlotId, 'SLOT_02');
    assert.equal(failEvents.length, 1);
    assert.equal(failEvents[0].fromSlotId, 'SLOT_01');
    assert.equal(failEvents[0].toSlotId, 'SLOT_02');
    assert.ok(failEvents[0].category === 'QUOTA_EXCEEDED' || failEvents[0].category === 'RATE_LIMITED');
    assert.equal(finalSnap.checkpoint?.queueCounts?.COMPLETED_VALID, 2);

    // Also confirm BILLING_DISABLED & INVALID_REQUEST NEVER auto-failover
    assert.equal(
      (await slotManager.trySafeFailoverOnError('SLOT_02', 'BILLING_DISABLED')).switched,
      false
    );
    assert.equal(
      (await slotManager.trySafeFailoverOnError('SLOT_02', 'INVALID_REQUEST')).switched,
      false
    );
  } finally {
    await server.close();
  }
});
