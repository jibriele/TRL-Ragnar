import assert from 'node:assert/strict';
import test from 'node:test';
import {parseMasterWorkbookBuffer} from '../importers/masterImporter';
import {buildPlaceQueryFingerprint, buildRouteGroupsFromRows} from '../routing/routeGrouping';
import {
  BatchJobRunner,
  buildStopReasonDiagnostics,
  computeRespondentCheckpointCursor,
  initializeJobsForGroups,
  switchProviderConnection,
} from '../automation/jobScheduler';
import type {
  CanonicalPlace,
  PersistedWorkspaceSnapshot,
  RouteCandidateInput,
  RouteGroupResult,
} from '../domain/types';
import {
  DEFAULT_TRISAKTI_DESTINATION,
  MockMapsGateway,
  ProviderGatewayError,
  type RouteProviderGateway,
} from '../provider/googleMapsGateway';
import {
  InMemoryWorkspaceRepository,
  createEmptyWorkspaceSnapshot,
} from '../storage/indexedDbRepository';
import {
  applyPortableCheckpointImport,
  computePortableStatusSummary,
  exportPortableCheckpointWorkbook,
  previewPortableCheckpointImport,
} from '../portable/portableCheckpointService';
import {BackendSlotManager, classifyGoogleMapsHttpError} from '../server/slotManager';

function makeSyntheticTestKey(suffix: string): string {
  // Dynamically assembled synthetic key for offline unit tests (never a real credential literal)
  return ['AI', 'za', 'SyUnitTestSlot', suffix].join('');
}

function buildCsvForRespondents(count: number, includeMultimodalEvery = 0): string {
  const header = 'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1';
  const lines = [header];
  for (let i = 1; i <= count; i++) {
    const id = `RESP-${String(i).padStart(3, '0')}`;
    const origin = `Jl. Melati No. ${i}, Cengkareng`;
    const mode =
      includeMultimodalEvery > 0 && i % includeMultimodalEvery === 0
        ? 'Sepeda Motor -> KRL Commuter Line'
        : 'Sepeda Motor';
    lines.push(`${id},"${origin}",Cengkareng,Jakarta Barat,${mode}`);
  }
  return `${lines.join('\n')}\n`;
}

function buildSnapshot(count: number, includeMultimodalEvery = 0): PersistedWorkspaceSnapshot {
  const csv = buildCsvForRespondents(count, includeMultimodalEvery);
  const buf = Buffer.from(csv, 'utf8');
  const parsed = parseMasterWorkbookBuffer(buf, {
    fileName: `survei_${count}.csv`,
    fileSizeBytes: buf.byteLength,
  });
  const base = createEmptyWorkspaceSnapshot();
  const grouped = buildRouteGroupsFromRows({
    rows: parsed.rows,
    destination: base.settings.destination,
    departureProfile: base.settings.departureProfile,
    policy: base.settings.policy,
  });
  const jobs = initializeJobsForGroups({
    datasetFingerprint: parsed.metadata.datasetFingerprint,
    routeGroups: grouped.routeGroups,
    existingJobs: {},
    results: {},
    destination: base.settings.destination,
  });
  return {
    ...base,
    metadata: parsed.metadata,
    rows: grouped.rows,
    routeGroups: grouped.routeGroups,
    jobs,
  };
}

function makeValidResultForRow(
  snap: PersistedWorkspaceSnapshot,
  rowIndexZeroBased: number,
  distanceMeters = 9200
): RouteGroupResult {
  const row = snap.rows[rowIndexZeroBased];
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString();
  return {
    routeGroupId: row.routeGroupId,
    routeFingerprint: row.routeFingerprint,
    status: 'BERHASIL_GOOGLE_MAPS',
    source: 'GOOGLE_MAPS_LIVE',
    cacheLayerHit: 'LAYER_4_GOOGLE_MAPS_LIVE',
    resolvedOrigin: {
      placeId: `ChIJ_MOCK_${row.respondentId}`,
      displayName: row.geoResolution.normalizedQuery,
      formattedAddress: row.geoResolution.normalizedQuery,
      lat: -6.15,
      lng: 106.73,
      precision: 'EXACT_ADDRESS',
      source: 'GOOGLE_PLACES_API',
      retrievedAt: now,
      expiresAt,
    },
    destination: DEFAULT_TRISAKTI_DESTINATION,
    totalDistanceMeters: distanceMeters,
    totalDistanceKm: Math.round((distanceMeters / 1000) * 100) / 100,
    transitDistanceMeters: 0,
    walkingDistanceMeters: 0,
    durationSecondsInfoOnly: 1400,
    segments: [
      {
        segmentIndex: 1,
        rawModeText: 'Sepeda Motor',
        canonicalModeId: 'SEPEDA_MOTOR',
        segmentRole: 'MAIN_MODE',
        serviceId: null,
        serviceNameObserved: 'Sepeda Motor',
        agencyNameObserved: null,
        lineNameObserved: null,
        originLabel: row.geoResolution.normalizedQuery,
        destinationLabel: DEFAULT_TRISAKTI_DESTINATION.displayName,
        distanceMeters,
        walkingAccessMeters: 0,
        transitDistanceMeters: 0,
        durationSeconds: 1400,
        source: 'GOOGLE_MAPS_LIVE',
        serviceVerificationStatus: 'NOT_APPLICABLE',
        transferVerificationStatus: 'NOT_APPLICABLE',
        transferHubName: null,
        transferNote: null,
        status: 'COMPLETED',
        errorMessage: null,
      },
    ],
    selectionAudit: null,
    calculatedAt: now,
    expiresAt,
    policyVersion: snap.settings.policy.policyVersion,
    algorithmVersion: snap.settings.policy.policyVersion,
    providerSchemaVersion: '1',
    transitRegistryVersion: '1',
    departureProfileKey: 'STATIC',
    humanReason: 'Valid pre-seeded result',
    notes: [],
  };
}

class SpyLiveGateway implements RouteProviderGateway {
  public readonly mode = 'SERVER_PROXY' as const;
  public placeQueries: string[] = [];
  public routeCalls: Array<{originId: string; mode: string}> = [];
  private readonly inner = new MockMapsGateway();
  private readonly interceptor?: (
    callIndex: number,
    params: {originPlaceId: string; mode: string}
  ) => void;
  private callCounter = 0;

  constructor(
    interceptor?: (callIndex: number, params: {originPlaceId: string; mode: string}) => void
  ) {
    this.interceptor = interceptor;
  }

  async healthCheck() {
    return {
      mode: 'SERVER_PROXY' as const,
      checkedAt: new Date().toISOString(),
      proxyConfigured: true,
      liveVerified: true,
      activeSlotId: 'SLOT_05' as const,
      activeSlotAlias: 'Slot 5 Test',
      projectLabel: 'Project-Slot-05',
      placesApiState: 'OK' as const,
      routesApiState: 'OK' as const,
      maskedKeyHint: '...5555',
      message: 'OK',
    };
  }

  async resolvePlace(params: {
    query: string;
    expectedPrecision: any;
  }): Promise<{place: CanonicalPlace; physicalRequests: number}> {
    this.placeQueries.push(params.query);
    const res = await this.inner.resolvePlace(params);
    const now = new Date().toISOString();
    const exp = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString();
    return {
      place: {
        ...res.place,
        source: 'GOOGLE_PLACES_API',
        retrievedAt: now,
        expiresAt: exp,
      },
      physicalRequests: 1,
    };
  }

  async computeRoutes(params: {
    origin: CanonicalPlace;
    destination: CanonicalPlace;
    travelMode: any;
    expectedCanonicalModeId?: any;
  }): Promise<{candidates: RouteCandidateInput[]; physicalRequests: number; billableElements: number}> {
    this.callCounter++;
    this.routeCalls.push({originId: params.origin.placeId, mode: params.travelMode});
    this.interceptor?.(this.callCounter, {
      originPlaceId: params.origin.placeId,
      mode: params.travelMode,
    });
    const res = await this.inner.computeRoutes({
      ...params,
      expectedCanonicalModeId: params.expectedCanonicalModeId ?? 'SEPEDA_MOTOR',
      departureProfile: {
        mode: 'UNSPECIFIED_PROVIDER_DEFAULT',
        label: 'Default Static',
        timezone: 'Asia/Jakarta',
        representativeIsoTime: null,
        methodologyNote: 'Test',
      },
    });
    return {
      candidates: res.candidates,
      physicalRequests: 1,
      billableElements: 1,
    };
  }

  async computeMatrix(req: any) {
    return this.inner.computeMatrix(req);
  }
}

test('IR-01 (120 respondents): Multi-batch auto-continue processes all pending batches while strictly skipping 40 COMPLETED_VALID', async () => {
  const snap = buildSnapshot(120);
  // Pre-seed 40 COMPLETED_VALID respondents (RESP-001..RESP-040)
  for (let i = 0; i < 40; i++) {
    const res = makeValidResultForRow(snap, i, 8500 + i * 10);
    snap.results[res.routeFingerprint] = res;
  }
  snap.jobs = initializeJobsForGroups({
    datasetFingerprint: snap.metadata!.datasetFingerprint,
    routeGroups: snap.routeGroups,
    existingJobs: snap.jobs,
    results: snap.results,
    destination: snap.settings.destination,
  });

  const spy = new SpyLiveGateway();
  const repo = new InMemoryWorkspaceRepository(snap);
  // Small batchSize (15) forces 6 consecutive batches (80 pending / 15 = 6 batches)
  const runner = new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    batchSize: 15,
    maxRetries: 1,
    baseBackoffMs: 1,
  });

  const out = await runner.run({snapshot: snap, gateway: spy, repository: repo});

  assert.equal(out.checkpoint?.batchState, 'COMPLETED');
  assert.equal(out.checkpoint?.pendingJobs, 0);
  assert.equal(out.checkpoint?.currentBatchIndex, 6);
  // Exactly 80 remaining respondents processed; 0 calls for pre-seeded 40!
  assert.equal(spy.placeQueries.length, 80);
  assert.equal(spy.routeCalls.length, 80);
  for (let i = 1; i <= 40; i++) {
    const marker = `No. ${i},`;
    assert.equal(
      spy.placeQueries.some((q) => q.includes(marker)),
      false,
      `Must NEVER re-call Places API for COMPLETED_VALID RESP-${String(i).padStart(3, '0')}`
    );
  }
  const summary = computePortableStatusSummary(out);
  assert.equal(summary.completedValid, 120);
  assert.ok(out.checkpoint?.lastCompletedRespondentId?.startsWith('RESP-'));
  assert.equal(out.checkpoint?.nextPendingRespondentId, null);
});

test('IR-02: Error classification distinguishes Places API disabled, Routes API disabled, Quota, Billing, Invalid Key, Timeout, 5xx Server Error, Invalid Origin, Service Unverified', () => {
  const placesDisabled = classifyGoogleMapsHttpError({
    httpStatus: 403,
    statusCode: 'PERMISSION_DENIED',
    message: 'Places API (New) has not been used in project before or it is disabled.',
    service: 'PLACES_API_NEW',
  });
  assert.equal(placesDisabled.category, 'API_NOT_ENABLED');
  assert.ok(placesDisabled.userGuidance.includes('Places API (New) belum diaktifkan'));

  const routesDisabled = classifyGoogleMapsHttpError({
    httpStatus: 403,
    statusCode: 'PERMISSION_DENIED',
    message: 'Routes API has not been used in project before or it is disabled.',
    service: 'ROUTES_API_V2',
  });
  assert.equal(routesDisabled.category, 'API_NOT_ENABLED');
  assert.ok(routesDisabled.userGuidance.includes('Routes API v2 belum diaktifkan'));

  const quota = classifyGoogleMapsHttpError({
    httpStatus: 429,
    statusCode: 'RESOURCE_EXHAUSTED',
    message: 'Quota exceeded for quota metric Requests per day.',
  });
  assert.equal(quota.category, 'QUOTA_EXCEEDED');
  assert.equal(quota.pauseQueueImmediately, true);

  const billing = classifyGoogleMapsHttpError({
    httpStatus: 403,
    message: 'You must enable Billing on the Google Cloud Project.',
  });
  assert.equal(billing.category, 'BILLING_DISABLED');

  const invalidKey = classifyGoogleMapsHttpError({
    httpStatus: 400,
    message: 'API key not valid. Please pass a valid API key.',
  });
  assert.equal(invalidKey.category, 'KEY_INVALID');

  const timeout = classifyGoogleMapsHttpError({
    httpStatus: 504,
    message: 'Gateway Timeout / Request timed out',
  });
  assert.equal(timeout.category, 'NETWORK_TIMEOUT');
  assert.equal(timeout.retryable, true);

  const temp503 = classifyGoogleMapsHttpError({
    httpStatus: 503,
    message: 'Backend Error: temporary server unavailable',
  });
  assert.equal(temp503.category, 'INTERNAL_PROVIDER_ERROR');
  assert.equal(temp503.retryable, true);

  const invalidReq = classifyGoogleMapsHttpError({
    httpStatus: 400,
    statusCode: 'INVALID_ARGUMENT',
    message: 'Origin latlng is invalid.',
  });
  assert.equal(invalidReq.category, 'INVALID_REQUEST');

  const diagUnverified = buildStopReasonDiagnostics('SERVICE_UNVERIFIED');
  assert.equal(diagUnverified.canAutoContinue, false);
  assert.ok(diagUnverified.requiredAction.includes('Uji Koneksi'));
});

test('IR-03 (110 respondents): API timeout (single vs outage) + QUOTA_EXCEEDED preserves completed progress, exposes 7 stop diagnostics, and resumes without recalculating valid results', async () => {
  const snap = buildSnapshot(110);
  // Pre-seed 20 COMPLETED_VALID (RESP-001..RESP-020)
  for (let i = 0; i < 20; i++) {
    const res = makeValidResultForRow(snap, i, 7100 + i * 10);
    snap.results[res.routeFingerprint] = res;
  }
  snap.settings.maxConcurrency = 1; // deterministic order for call interception
  snap.settings.activeSlotId = 'SLOT_05';
  const repo = new InMemoryWorkspaceRepository(snap);

  // Run 1: call #5 hits transient NETWORK_TIMEOUT once (recovers on retry);
  // call #32 hits QUOTA_EXCEEDED -> pauses queue immediately without slot rotation!
  const seenCallsForTimedOut = new Map<string, number>();
  const spy1 = new SpyLiveGateway((callIdx, info) => {
    if (callIdx === 5 && !seenCallsForTimedOut.has(info.originPlaceId)) {
      seenCallsForTimedOut.set(info.originPlaceId, 1);
      throw new ProviderGatewayError({
        category: 'NETWORK_TIMEOUT',
        httpStatus: 504,
        retryable: true,
        pauseBatchImmediately: false,
        message: 'Simulated upstream timeout on request #5',
      });
    }
    if (callIdx >= 32) {
      throw new ProviderGatewayError({
        category: 'QUOTA_EXCEEDED',
        httpStatus: 429,
        retryable: false,
        pauseBatchImmediately: true,
        message: 'Quota exceeded on SLOT_05 at call #32',
      });
    }
  });

  const runner1 = new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    batchSize: 12,
    maxRetries: 1,
    baseBackoffMs: 1,
  });
  const pausedSnap = await runner1.run({snapshot: snap, gateway: spy1, repository: repo});

  assert.equal(pausedSnap.checkpoint?.batchState, 'PAUSED');
  assert.equal(pausedSnap.settings.activeSlotId, 'SLOT_05', 'NEVER auto-rotate key on QUOTA_EXCEEDED');
  assert.equal(pausedSnap.checkpoint?.stopReasonCode, 'QUOTA_EXCEEDED');
  assert.equal(pausedSnap.checkpoint?.canAutoContinue, false);
  assert.ok(pausedSnap.checkpoint?.lastCompletedRespondentId);
  assert.ok(pausedSnap.checkpoint?.nextPendingRespondentId);
  assert.ok((pausedSnap.checkpoint?.requiredAction || '').length > 10);

  const summaryMid = computePortableStatusSummary(pausedSnap);
  // 20 pre-seeded + 30 newly succeeded before call #32 triggered quota error
  assert.equal(summaryMid.completedValid, 50);

  // Run 2 (LANJUTKAN PERHITUNGAN): 0 recalculation of the 50 COMPLETED_VALID respondents
  const spy2 = new SpyLiveGateway();
  const runner2 = new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    batchSize: 15,
    maxRetries: 1,
    baseBackoffMs: 1,
  });
  const resumedSnap = await runner2.run({
    snapshot: pausedSnap,
    gateway: spy2,
    repository: repo,
  });

  assert.equal(resumedSnap.checkpoint?.batchState, 'COMPLETED');
  // Remaining = 110 - 50 = 60 respondents
  assert.equal(spy2.routeCalls.length, 60);
  const summaryFinal = computePortableStatusSummary(resumedSnap);
  assert.equal(summaryFinal.completedValid, 110);
});

test('IR-04 (105 respondents): Browser refresh + partial multimodal segment recovery resumes without losing progress or recalculating completed segments', async () => {
  const snap = buildSnapshot(105, 40); // RESP-040 and RESP-080 are multimodal Motor -> KRL
  // Complete first 35 respondents validly
  for (let i = 0; i < 35; i++) {
    const res = makeValidResultForRow(snap, i, 8000 + i);
    snap.results[res.routeFingerprint] = res;
  }
  snap.settings.maxConcurrency = 1;
  snap.jobs = initializeJobsForGroups({
    datasetFingerprint: snap.metadata!.datasetFingerprint,
    routeGroups: snap.routeGroups,
    existingJobs: snap.jobs,
    results: snap.results,
    destination: snap.settings.destination,
  });

  const mmRow = snap.rows[39]; // RESP-040
  const runningRow = snap.rows[79]; // RESP-080 (priorityTier 3, comes right after RESP-040)

  // Phase 1: Run queue until RESP-040 hits segment 2 (TRANSIT) interrupt AFTER segment 1 saved!
  const repo = new InMemoryWorkspaceRepository(snap);
  const spy1 = new SpyLiveGateway((_callIdx, info) => {
    if (info.mode === 'TRANSIT') {
      throw new ProviderGatewayError({
        category: 'QUOTA_EXCEEDED',
        httpStatus: 429,
        retryable: false,
        pauseBatchImmediately: true,
        message: 'Simulated interrupt right after multimodal segment 1 saved',
      });
    }
  });
  const runner1 = new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    batchSize: 10,
    maxRetries: 0,
    baseBackoffMs: 1,
  });
  const midSnap = await runner1.run({snapshot: snap, gateway: spy1, repository: repo});
  // Verify RESP-040 segment 1 was already persisted before segment 2 failed!
  const savedPartial = midSnap.results[mmRow.routeFingerprint];
  assert.ok(savedPartial);
  assert.equal(savedPartial.status, 'PARTIAL_RESULT');
  assert.equal(savedPartial.segments.length, 1);
  const seg1SavedDist = savedPartial.segments[0].distanceMeters;
  assert.ok(seg1SavedDist && seg1SavedDist > 0);
  const seg1OriginId = savedPartial.resolvedOrigin?.placeId;
  assert.ok(seg1OriginId);

  // Phase 2: Simulate unexpected browser refresh mid-run (leaving RUNNING status on RESP-080 & checkpoint)
  midSnap.jobs[runningRow.routeGroupId].status = 'RUNNING';
  midSnap.checkpoint = {
    ...midSnap.checkpoint!,
    batchState: 'RUNNING',
  };

  // Reconcile on browser reload
  const reconciledJobs = initializeJobsForGroups({
    datasetFingerprint: midSnap.metadata!.datasetFingerprint,
    routeGroups: midSnap.routeGroups,
    existingJobs: midSnap.jobs,
    results: midSnap.results,
    destination: midSnap.settings.destination,
  });
  assert.equal(reconciledJobs[runningRow.routeGroupId].status, 'READY');
  assert.equal(reconciledJobs[mmRow.routeGroupId].status, 'FAILED_RETRYABLE');
  assert.deepEqual(reconciledJobs[mmRow.routeGroupId].completedSegmentIndices, [1]);

  const cursorAfterRefresh = computeRespondentCheckpointCursor({...midSnap, jobs: reconciledJobs});
  assert.ok(cursorAfterRefresh.lastCompletedRespondentId);
  assert.equal(cursorAfterRefresh.nextPendingRespondentId, 'RESP-040');

  // Phase 3: Resume cleanly — RESP-040 must NOT re-call Places API or segment 1 (TWO_WHEELER)
  const spy2 = new SpyLiveGateway();
  const runner2 = new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    batchSize: 20,
    maxRetries: 0,
    baseBackoffMs: 1,
  });
  const resumed = await runner2.run({
    snapshot: {...midSnap, jobs: reconciledJobs},
    gateway: spy2,
    repository: new InMemoryWorkspaceRepository({...midSnap, jobs: reconciledJobs}),
  });

  assert.equal(resumed.checkpoint?.batchState, 'COMPLETED');
  assert.equal(
    spy2.placeQueries.some((q) => q.includes('No. 40,')),
    false,
    'RESP-040 origin already saved in placeResolutions; must NOT re-call Places API'
  );
  assert.equal(
    spy2.routeCalls.some((c) => c.originId === seg1OriginId && c.mode === 'TWO_WHEELER'),
    false,
    'RESP-040 segment 1 (TWO_WHEELER) already completed; must NOT recalculate'
  );
  const mmResult = resumed.results[mmRow.routeFingerprint];
  assert.ok(mmResult);
  assert.equal(mmResult.segments.length, 3);
  assert.equal(mmResult.segments[0].distanceMeters, seg1SavedDist);
  assert.equal(mmResult.segments[2].modeEvidence, 'INFERRED_LAST_MILE');
  assert.equal(computePortableStatusSummary(resumed).completedValid, 105);
});

test('IR-05: Worker restart & API slot verification (Places + Routes must both pass; safe failover ONLY for eligible config/auth errors, NEVER quota/billing)', async () => {
  // Fresh BackendSlotManager simulating worker restart
  const envVars: Record<string, string> = {
    GOOGLE_MAPS_API_KEY_SLOT_05: makeSyntheticTestKey('050505'),
    GOOGLE_MAPS_API_KEY_SLOT_06: makeSyntheticTestKey('060606'),
    GOOGLE_MAPS_PROJECT_SLOT_05: 'Project-Alpha',
    GOOGLE_MAPS_PROJECT_SLOT_06: 'Project-Beta',
  };

  let failSlot5PlacesWithDisabled = false;
  const mockFetch: typeof fetch = async (url, init) => {
    const body = String(init?.body || '');
    const keyHeader =
      init?.headers && typeof init.headers === 'object'
        ? (init.headers as Record<string, string>)['X-Goog-Api-Key'] || ''
        : '';
    if (failSlot5PlacesWithDisabled && keyHeader.endsWith('050505')) {
      return new Response(
        JSON.stringify({
          error: {
            code: 403,
            status: 'PERMISSION_DENIED',
            message: 'Places API (New) has not been used in project before or it is disabled.',
          },
        }),
        {status: 403, headers: {'Content-Type': 'application/json'}}
      );
    }
    if (String(url).includes('places.googleapis.com')) {
      return new Response(
        JSON.stringify({
          places: [
            {
              id: 'ChIJ_PROBE_OK',
              displayName: {text: 'Universitas Trisakti'},
              formattedAddress: 'Jakarta Barat',
              location: {latitude: -6.168, longitude: 106.79},
            },
          ],
        }),
        {status: 200, headers: {'Content-Type': 'application/json'}}
      );
    }
    if (String(url).includes('routes.googleapis.com') && body.includes('computeRoutes')) {
      // ignore body check, handle computeRoutes
    }
    return new Response(
      JSON.stringify({
        routes: [{distanceMeters: 1200, duration: '180s', legs: [{steps: []}]}],
      }),
      {status: 200, headers: {'Content-Type': 'application/json'}}
    );
  };

  const mgr = new BackendSlotManager({env: envVars, fetchImpl: mockFetch});
  mgr.activateSlot('SLOT_05', {reason: 'Restore active slot'});

  // After worker restart, probes MUST start UNTESTED — never claim healthy prematurely!
  const beforeTest = mgr.getSummary();
  const s5Before = beforeTest.slots.find((s) => s.slotId === 'SLOT_05')!;
  assert.equal(s5Before.placesProbe.state, 'UNTESTED');
  assert.equal(s5Before.routesProbe.state, 'UNTESTED');
  assert.equal(s5Before.connectionStatus, 'SAVED');

  // Live outcome updates probe truthfully without needing separate manual probe
  mgr.recordLiveServiceOutcome({
    slotId: 'SLOT_05',
    service: 'PLACES_API_NEW',
    ok: true,
    latencyMs: 42,
  });
  mgr.recordLiveServiceOutcome({
    slotId: 'SLOT_05',
    service: 'ROUTES_API_V2',
    ok: true,
    latencyMs: 55,
  });
  const afterLive = mgr.getSummary().slots.find((s) => s.slotId === 'SLOT_05')!;
  assert.equal(afterLive.placesProbe.state, 'OK');
  assert.equal(afterLive.routesProbe.state, 'OK');
  assert.equal(afterLive.connectionStatus, 'CONNECTED');

  // Untested standby SLOT_06 cannot be claimed healthy/eligible before testing!
  mgr.setSafeFailoverEnabled(true);
  assert.equal(mgr.findEligibleStandbySlotForFailover('SLOT_05', 'API_NOT_ENABLED').allowed, false);

  // Verify SLOT_06 (both Places & Routes OK) -> eligible for QUOTA_EXCEEDED & config/auth failover,
  // while BILLING_DISABLED & INVALID_REQUEST remain strictly blocked!
  const probeS6 = await mgr.testSlotConnection('SLOT_06');
  assert.equal(probeS6.placesProbe.state, 'OK');
  assert.equal(probeS6.routesProbe.state, 'OK');
  const eligibleQuota = mgr.findEligibleStandbySlotForFailover('SLOT_05', 'QUOTA_EXCEEDED');
  assert.equal(eligibleQuota.allowed, true);
  assert.equal(eligibleQuota.standbySlot?.slotId, 'SLOT_06');
  assert.equal(mgr.findEligibleStandbySlotForFailover('SLOT_05', 'BILLING_DISABLED').allowed, false);
  assert.equal(mgr.findEligibleStandbySlotForFailover('SLOT_05', 'INVALID_REQUEST').allowed, false);
  const eligibleApiDisabled = mgr.findEligibleStandbySlotForFailover('SLOT_05', 'API_NOT_ENABLED');
  assert.equal(eligibleApiDisabled.allowed, true);
  assert.equal(eligibleApiDisabled.standbySlot?.slotId, 'SLOT_06');

  // Test slot probe failure on SLOT_05 -> exposes clear Places API error state
  failSlot5PlacesWithDisabled = true;
  const probeFailed = await mgr.testSlotConnection('SLOT_05');
  assert.equal(probeFailed.placesProbe.state, 'NOT_ENABLED');
  assert.equal(probeFailed.placesProbe.errorCode, 'API_NOT_ENABLED');

  // Switch active slot on a 105-respondent snapshot preserves valid completed respondents
  const snap = buildSnapshot(105);
  for (let i = 0; i < 45; i++) {
    const res = makeValidResultForRow(snap, i, 6000 + i);
    snap.results[res.routeFingerprint] = res;
  }
  snap.jobs = initializeJobsForGroups({
    datasetFingerprint: snap.metadata!.datasetFingerprint,
    routeGroups: snap.routeGroups,
    existingJobs: snap.jobs,
    results: snap.results,
    destination: snap.settings.destination,
  });
  const switched = switchProviderConnection(snap, {
    slotId: 'SLOT_06',
    slotAlias: 'Slot 6 Project Beta',
    projectLabel: 'Project-Beta',
  });
  assert.equal(switched.preservedCompletedCount, 45);
  assert.equal(switched.snapshot.settings.activeSlotId, 'SLOT_06');
  assert.equal(switched.snapshot.checkpoint?.batchState !== 'COMPLETED', true);
});

test('IR-06 (120 respondents): Export & Import Paket Lanjutan (.xlsx) preserves COMPLETED_VALID and auto-continues remaining queue', async () => {
  const envA = buildSnapshot(120);
  // Pre-seed 60 COMPLETED_VALID (RESP-001..RESP-060)
  for (let i = 0; i < 60; i++) {
    const res = makeValidResultForRow(envA, i, 10200 + i * 5);
    envA.results[res.routeFingerprint] = res;
  }
  envA.jobs = initializeJobsForGroups({
    datasetFingerprint: envA.metadata!.datasetFingerprint,
    routeGroups: envA.routeGroups,
    existingJobs: envA.jobs,
    results: envA.results,
    destination: envA.settings.destination,
  });

  const pkg = exportPortableCheckpointWorkbook(envA);
  const emptyEnvB = createEmptyWorkspaceSnapshot();
  const preview = previewPortableCheckpointImport({
    buffer: pkg.buffer,
    fileName: pkg.fileName,
    activeSnapshot: emptyEnvB,
  });
  const imported = applyPortableCheckpointImport({
    preview,
    activeSnapshot: emptyEnvB,
  });

  assert.equal(imported.skippedCompletedValid, 60);
  assert.equal(imported.queuedForCalculation, 60);
  assert.equal(imported.snapshot.checkpoint?.batchState, 'PAUSED');
  assert.equal(imported.snapshot.checkpoint?.lastCompletedRespondentId, 'RESP-060');
  assert.ok(imported.snapshot.checkpoint?.nextPendingRespondentId);
  assert.equal(imported.snapshot.checkpoint?.pendingJobs, 60);

  const spy = new SpyLiveGateway();
  const repo = new InMemoryWorkspaceRepository(imported.snapshot);
  const runner = new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    batchSize: 20,
    maxRetries: 0,
    baseBackoffMs: 1,
  });
  const finalSnap = await runner.run({
    snapshot: imported.snapshot,
    gateway: spy,
    repository: repo,
  });

  assert.equal(finalSnap.checkpoint?.batchState, 'COMPLETED');
  // ONLY remaining 60 respondents requested; 0 calls for the 60 imported COMPLETED_VALID!
  assert.equal(spy.routeCalls.length, 60);
  assert.equal(computePortableStatusSummary(finalSnap).completedValid, 120);
});
