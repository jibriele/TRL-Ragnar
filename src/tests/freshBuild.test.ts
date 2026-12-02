import assert from 'node:assert/strict';
import test from 'node:test';
import * as XLSX from 'xlsx';
import {
  BatchJobRunner,
  buildPreflightSummary,
  initializeJobsForGroups,
  switchProviderConnection,
  validateAndImportLegacyCacheJson,
} from '../automation/jobScheduler';
import {
  ALGORITHM_VERSION,
  POLICY_VERSION,
  type CanonicalPlace,
  type OriginPrecisionClass,
  type PersistedWorkspaceSnapshot,
} from '../domain/types';
import {
  MASTER_OUTPUT_COLUMNS,
  buildMasterResultWorkbook,
} from '../exporters/masterExporter';
import {
  SAMPLE_MASTER_ROWS,
  buildSampleMasterExcelBuffer,
} from '../fixtures/sampleMasterFixture';
import {parseMasterWorkbookBuffer} from '../importers/masterImporter';
import {resolveGeographicOrigin} from '../intelligence/geographicIntelligence';
import {parseRespondentModePlan} from '../intelligence/modeParser';
import {verifyTransitServiceEvidence} from '../intelligence/transitRegistry';
import {
  DEFAULT_TRISAKTI_DESTINATION,
  MockMapsGateway,
  computeCacheExpiryIso,
  type ComputeRoutesRequest,
  type ComputeRoutesResponse,
  type MockGatewayOptions,
  type RouteProviderGateway,
} from '../provider/googleMapsGateway';
import {buildRouteFingerprint, buildRouteGroupsFromRows} from '../routing/routeGrouping';
import {
  DEFAULT_DEPARTURE_PROFILES,
  DEFAULT_ROUTE_OBJECTIVE_POLICY,
  selectBestRouteCandidate,
} from '../routing/routePolicy';
import {
  InMemoryWorkspaceRepository,
  createEmptyWorkspaceSnapshot,
} from '../storage/indexedDbRepository';

/**
 * Deterministic in-process test double simulating SERVER_PROXY Google Maps Live responses
 * (0 real external network requests) so live-path tests verify BERHASIL_GOOGLE_MAPS,
 * caching, and resume cleanly while MockMapsGateway tests honest Dry-Run separation.
 */
class SimulatedLiveProxyGateway implements RouteProviderGateway {
  public readonly mode = 'SERVER_PROXY' as const;
  private readonly inner: MockMapsGateway;

  constructor(options: MockGatewayOptions = {}) {
    this.inner = new MockMapsGateway(options);
  }

  get computeRoutesCallCount(): number {
    return this.inner.computeRoutesCallCount;
  }

  async healthCheck() {
    return {
      mode: 'SERVER_PROXY' as const,
      proxyConfigured: true,
      liveVerified: true,
      projectLabel: 'Test-Live-Proxy',
      checkedAt: new Date().toISOString(),
      message: 'Simulated live proxy ready',
    };
  }

  async resolvePlace(params: {
    query: string;
    expectedPrecision: OriginPrecisionClass;
  }): Promise<{place: CanonicalPlace; physicalRequests: number}> {
    const res = await this.inner.resolvePlace(params);
    return {
      place: {
        ...res.place,
        placeId: `ChIJ_test_${res.place.placeId}`,
        source: 'GOOGLE_PLACES_API',
      },
      physicalRequests: 1,
    };
  }

  async computeRoutes(req: ComputeRoutesRequest): Promise<ComputeRoutesResponse> {
    const res = await this.inner.computeRoutes(req);
    return {
      candidates: res.candidates,
      physicalRequests: 1,
      billableElements: 1,
    };
  }

  async computeMatrix(req: Parameters<RouteProviderGateway['computeMatrix']>[0]) {
    const res = await this.inner.computeMatrix(req);
    return {
      elements: res.elements,
      physicalRequests: 1,
      billableElements: req.origins.length,
    };
  }
}

function buildSnapshotFromSample(): PersistedWorkspaceSnapshot {
  const buf = buildSampleMasterExcelBuffer();
  const parsed = parseMasterWorkbookBuffer(buf, {
    fileName: 'Sample_Master.xlsx',
    fileSizeBytes: buf.byteLength,
  });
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

test('Scenario 1: Master upload detects real data sheet, offset header rows (1..50), CSV, and PII without API calls', () => {
  const sampleBuf = buildSampleMasterExcelBuffer();
  const parsed = parseMasterWorkbookBuffer(sampleBuf, {
    fileName: 'Master_Survei.xlsx',
    fileSizeBytes: sampleBuf.byteLength,
  });
  assert.equal(parsed.metadata.selectedSheetName, 'Master_Data_Survei');
  assert.equal(parsed.rows.length, SAMPLE_MASTER_ROWS.length);
  assert.ok(parsed.metadata.piiColumnsDetected.includes('Nama_Responden'));
  assert.ok(parsed.metadata.piiColumnsDetected.includes('Email'));

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['LAPORAN MASTER SURVEI TRANSPORTASI'],
    ['Catatan: Data mentah'],
    [''],
    ['Alamat Domisili', 'Kecamatan', 'Kota/Kab', 'Moda Pergi', 'Moda Pulang'],
    ['Jl. Sudirman No 10', 'Tanah Abang', 'Jakarta Pusat', 'Sepeda Motor', 'Mobil Pribadi'],
    ['Jl. Margonda Raya No 5', 'Beji', 'Kota Depok', 'KRL Commuter Line', 'TransJakarta'],
  ]);
  XLSX.utils.book_append_sheet(wb, ws, 'Survei_Utama');
  const offsetBuf = new Uint8Array(XLSX.write(wb, {bookType: 'xlsx', type: 'array'}) as ArrayBuffer);
  const offsetParsed = parseMasterWorkbookBuffer(offsetBuf, {
    fileName: 'Offset_Header.xlsx',
    fileSizeBytes: offsetBuf.byteLength,
  });
  assert.equal(offsetParsed.metadata.headerRowIndex, 3);
  assert.equal(offsetParsed.rows.length, 2);
  assert.equal(offsetParsed.rows[0].respondentId, 'ROW-000001');
  assert.equal(offsetParsed.rows[1].respondentId, 'ROW-000002');
  assert.equal(offsetParsed.rows[0].idWasGenerated, true);

  const csvText =
    '\uFEFFID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
    'CSV-1,"Jl. Kemang Raya No. 8",Mampang Prapatan,Jakarta Selatan,Mobil Pribadi\n';
  const csvParsed = parseMasterWorkbookBuffer(csvText, {
    fileName: 'master.csv',
    fileSizeBytes: csvText.length,
  });
  assert.equal(csvParsed.rows.length, 1);
  assert.equal(csvParsed.rows[0].respondentId, 'CSV-1');
  assert.equal(csvParsed.rows[0].modePlan.segments[0].canonicalModeId, 'MOBIL_PRIBADI');
});

test('Scenario 2 & Policy: Respondent First, Distance Second chooses shortest compliant network distance over faster longer route', () => {
  const modePlan = parseRespondentModePlan({modeOutbound1Raw: 'Sepeda Motor'});
  const geo = resolveGeographicOrigin({
    originRaw: 'Jl. Margonda Raya No. 120',
    subdistrictRaw: 'Beji',
    cityRegencyRaw: 'Kota Depok',
  });

  const decision = selectBestRouteCandidate({
    modePlan,
    geoResolution: geo,
    candidates: [
      {
        candidateId: 'faster_but_longer',
        providerTravelMode: 'TWO_WHEELER',
        totalDistanceMeters: 31500,
        transitDistanceMeters: 0,
        walkingDistanceMeters: 0,
        durationSeconds: 2100,
        transferCount: 0,
        observedSteps: [{travelMode: 'TWO_WHEELER', distanceMeters: 31500}],
      },
      {
        candidateId: 'slower_but_shorter',
        providerTravelMode: 'TWO_WHEELER',
        totalDistanceMeters: 26400,
        transitDistanceMeters: 0,
        walkingDistanceMeters: 0,
        durationSeconds: 2950,
        transferCount: 0,
        observedSteps: [{travelMode: 'TWO_WHEELER', distanceMeters: 26400}],
      },
      {
        candidateId: 'wrong_mode_shorter',
        providerTravelMode: 'DRIVE',
        totalDistanceMeters: 22000,
        transitDistanceMeters: 0,
        walkingDistanceMeters: 0,
        durationSeconds: 1800,
        transferCount: 0,
        observedSteps: [{travelMode: 'DRIVE', distanceMeters: 22000}],
      },
    ],
  });

  assert.equal(decision.status, 'BERHASIL_GOOGLE_MAPS');
  assert.equal(decision.selected?.candidateId, 'slower_but_shorter');
  assert.equal(decision.selected?.totalDistanceMeters, 26400);
  const wrongModeEval = decision.audit.evaluatedCandidates.find(
    (c) => c.candidateId === 'wrong_mode_shorter'
  );
  assert.equal(wrongModeEval?.compliant, false);
});

test('Scenario 3: Duplicate origin + mode respondents deduplicate into 1 API call and map back to all rows', async () => {
  const snap = buildSnapshotFromSample();
  const preflight = buildPreflightSummary(snap);
  assert.equal(preflight.externalRequestsSent, 0);
  assert.equal(snap.rows[0].routeGroupId, snap.rows[1].routeGroupId);
  assert.equal(snap.rows[1].routeGroupId, snap.rows[2].routeGroupId);
  assert.ok(preflight.duplicateRowsSaved >= 2);

  const repo = new InMemoryWorkspaceRepository(snap);
  const gateway = new SimulatedLiveProxyGateway();
  const runner = new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'GOOGLE_MAPS_LIVE'});
  const finished = await runner.run({snapshot: snap, gateway, repository: repo});

  const group1 = finished.routeGroups.find((g) => g.routeGroupId === finished.rows[0].routeGroupId);
  assert.equal(group1?.respondentCount, 3);
  const res1 = finished.results[finished.rows[0].routeFingerprint];
  assert.equal(res1.status, 'BERHASIL_GOOGLE_MAPS');
  assert.ok((res1.totalDistanceMeters || 0) > 0);
});

test('Scenario 4: Pipe `KRL | MRT` picks KRL operationally, records MRT as unselected alternative without statistical claim', () => {
  const plan = parseRespondentModePlan({modeOutbound1Raw: 'KRL | MRT'});
  assert.equal(plan.decisionCategory, 'EXPLICIT');
  assert.equal(plan.segments.length, 1);
  assert.equal(plan.segments[0].canonicalModeId, 'KRL_COMMUTER');
  assert.deepEqual(plan.unselectedPipeAlternatives, ['MRT']);
  assert.ok(plan.pipePolicyNote?.includes('Pilihan pertama dipakai'));
  assert.ok(!plan.pipePolicyNote?.toLowerCase().includes('lebih sering'));
});

test('Scenario 5: Multimodal `KRL -> TransJakarta -> Ojol (Gojek/Grab)` preserves order, verifies transfers, and handles INCOMPLETE & TRANSFER_BELUM_TERVERIFIKASI', async () => {
  const plan = parseRespondentModePlan({
    modeOutbound1Raw: 'KRL -> TransJakarta -> Ojol (Gojek/Grab)',
  });
  assert.equal(plan.decisionCategory, 'EXPLICIT');
  assert.equal(plan.isMultimodal, true);
  assert.equal(plan.segments.length, 3);
  assert.equal(plan.segments[0].canonicalModeId, 'KRL_COMMUTER');
  assert.equal(plan.segments[1].canonicalModeId, 'TRANSJAKARTA');
  assert.equal(plan.segments[2].canonicalModeId, 'OJOL_MOTOR');
  assert.equal(plan.segments[2].isTechnicalNetworkProxy, true);

  // 5A: Valid verified multimodal run (simulated live proxy)
  const snapValid = buildSnapshotFromSample();
  const mmRow = snapValid.rows.find((r) => r.respondentId === 'TRK-005')!;
  const runnerValid = new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'GOOGLE_MAPS_LIVE'});
  const outValid = await runnerValid.run({
    snapshot: snapValid,
    gateway: new SimulatedLiveProxyGateway(),
    repository: new InMemoryWorkspaceRepository(snapValid),
  });
  const mmRes = outValid.results[mmRow.routeFingerprint];
  assert.equal(mmRes.status, 'BERHASIL_GOOGLE_MAPS');
  assert.equal(mmRes.segments.length, 3);
  const segSum = mmRes.segments.reduce((acc, s) => acc + (s.distanceMeters || 0), 0);
  assert.equal(mmRes.totalDistanceMeters, segSum);

  // 5B: Incomplete segment -> MUST be INCOMPLETE with null distance (NO fake straight-line!)
  const snapInc = buildSnapshotFromSample();
  const runnerInc = new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'DRY_RUN_MOCK'});
  const outInc = await runnerInc.run({
    snapshot: snapInc,
    gateway: new MockMapsGateway({forceIncompleteMultimodalSegmentIndex: 2}),
    repository: new InMemoryWorkspaceRepository(snapInc),
  });
  const incRes = outInc.results[mmRow.routeFingerprint];
  assert.equal(incRes.status, 'INCOMPLETE');
  assert.equal(incRes.totalDistanceMeters, null);

  // 5C: Unverified transfer hub -> MUST be TRANSFER_BELUM_TERVERIFIKASI with null distance
  const snapUnv = buildSnapshotFromSample();
  const runnerUnv = new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'DRY_RUN_MOCK'});
  const outUnv = await runnerUnv.run({
    snapshot: snapUnv,
    gateway: new MockMapsGateway({forceUnverifiedTransfer: true}),
    repository: new InMemoryWorkspaceRepository(snapUnv),
  });
  const unvRes = outUnv.results[mmRow.routeFingerprint];
  assert.equal(unvRes.status, 'TRANSFER_BELUM_TERVERIFIKASI');
  assert.equal(unvRes.totalDistanceMeters, null);
});

test('Scenario 6 & Strict Transit Evidence: Generic public transport infers honestly & generic BUS/RAIL never proves TransJakarta/KRL', () => {
  const cisaruaMode = parseRespondentModePlan({
    modeOutbound1Raw: 'Transportasi Umum Massal',
    kecamatan: 'Cisarua',
    kotaKabupaten: 'Kabupaten Bogor',
  });
  assert.equal(cisaruaMode.decisionCategory, 'INFERRED');
  assert.ok(!cisaruaMode.reason.includes('KRL Commuter Line'));

  const tjGenericBusCheck = verifyTransitServiceEvidence({
    expectedModeId: 'TRANSJAKARTA',
    observedSteps: [{travelMode: 'TRANSIT', vehicleType: 'BUS', agencyName: 'Local Bus', lineName: 'Route 1'}],
  });
  assert.equal(tjGenericBusCheck.verified, false);
  assert.equal(tjGenericBusCheck.status, 'SERVICE_UNVERIFIED');

  const krlGenericRailCheck = verifyTransitServiceEvidence({
    expectedModeId: 'KRL_COMMUTER',
    observedSteps: [{travelMode: 'TRANSIT', vehicleType: 'RAIL', agencyName: 'Unknown Rail', lineName: 'Line A'}],
  });
  assert.equal(krlGenericRailCheck.verified, false);

  const lrtCrossCheck = verifyTransitServiceEvidence({
    expectedModeId: 'LRT_JAKARTA',
    observedSteps: [
      {travelMode: 'TRANSIT', vehicleType: 'LIGHT_RAIL', agencyName: 'KAI LRT Jabodebek', lineName: 'Cibubur Line'},
    ],
  });
  assert.equal(lrtCrossCheck.verified, false);
});

test('Scenario 7 & 8: Placeholders (`Rumah`, `Kec`) blocked before API; homonym `Bogor` flagged; `Kota Bogor` labeled BERHASIL_DENGAN_PROKSI', async () => {
  const rumahGeo = resolveGeographicOrigin({originRaw: 'Rumah'});
  assert.equal(rumahGeo.precisionClass, 'UNRESOLVED');
  assert.equal(rumahGeo.isBlockedPlaceholder, true);

  const kecGeo = resolveGeographicOrigin({originRaw: 'Kec'});
  assert.equal(kecGeo.precisionClass, 'UNRESOLVED');
  assert.equal(kecGeo.isBlockedPlaceholder, true);

  const bogorHomonym = resolveGeographicOrigin({originRaw: 'Bogor', cityRegencyRaw: 'Bogor'});
  assert.equal(bogorHomonym.isHomonymAmbiguous, true);
  assert.equal(bogorHomonym.requiresReview, true);
  assert.equal(bogorHomonym.precisionClass, 'UNRESOLVED');

  const cibinongDisambig = resolveGeographicOrigin({
    originRaw: 'Bogor',
    subdistrictRaw: 'Cibinong',
    cityRegencyRaw: 'Bogor',
  });
  assert.equal(cibinongDisambig.isHomonymAmbiguous, false);
  assert.equal(cibinongDisambig.kotaKabupaten, 'Kabupaten Bogor');
  assert.equal(cibinongDisambig.precisionClass, 'SUBDISTRICT_PROXY');

  const snap = buildSnapshotFromSample();
  const runner = new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'GOOGLE_MAPS_LIVE'});
  const finished = await runner.run({
    snapshot: snap,
    gateway: new SimulatedLiveProxyGateway(),
    repository: new InMemoryWorkspaceRepository(snap),
  });

  const rowRumah = finished.rows.find((r) => r.respondentId === 'TRK-008')!;
  const rowBogor = finished.rows.find((r) => r.respondentId === 'TRK-010')!;
  const rowKotaBogor = finished.rows.find((r) => r.respondentId === 'TRK-011')!;

  assert.equal(finished.jobs[rowRumah.routeGroupId].status, 'SKIPPED');
  assert.equal(finished.results[rowRumah.routeFingerprint], undefined);
  assert.equal(finished.jobs[rowBogor.routeGroupId].status, 'NEEDS_REVIEW');
  assert.equal(finished.results[rowBogor.routeFingerprint], undefined);
  assert.equal(finished.results[rowKotaBogor.routeFingerprint].status, 'BERHASIL_DENGAN_PROKSI');
});

test('Scenario 9: Generic `Kendaraan Pribadi`, `Bajaj`, ambiguous separators -> AMBIGUOUS; return mode column ignored', () => {
  const priv = parseRespondentModePlan({modeOutbound1Raw: 'Kendaraan Pribadi'});
  assert.equal(priv.decisionCategory, 'AMBIGUOUS');
  assert.equal(priv.segments[0].providerTravelMode, null);

  const bajaj = parseRespondentModePlan({modeOutbound1Raw: 'Bajaj'});
  assert.equal(bajaj.decisionCategory, 'AMBIGUOUS');
  assert.equal(bajaj.segments[0].providerTravelMode, null);

  const slashAmbig = parseRespondentModePlan({modeOutbound1Raw: 'KRL / TransJakarta'});
  assert.equal(slashAmbig.decisionCategory, 'AMBIGUOUS');
  assert.ok(slashAmbig.ambiguousDelimiters.includes('/'));

  const outboundOnly = parseRespondentModePlan({
    modeOutbound1Raw: 'Sepeda Motor',
    modeReturnIgnoredRaw: 'KRL Commuter Line',
  });
  assert.equal(outboundOnly.segments.length, 1);
  assert.equal(outboundOnly.segments[0].canonicalModeId, 'SEPEDA_MOTOR');
  assert.equal(outboundOnly.returnColumnIgnored, true);
});

test('Scenario 10: Persistence, QUOTA_EXCEEDED circuit breaker pause, Connection Switch without recalculating completed jobs, and Legacy Cache JSON validator', async () => {
  const snap = buildSnapshotFromSample();
  snap.settings.maxConcurrency = 1;
  const repo = new InMemoryWorkspaceRepository(snap);

  const gw1 = new SimulatedLiveProxyGateway({
    injectErrorOnCall: {
      callNumber: 3,
      category: 'QUOTA_EXCEEDED',
      message: 'Quota exceeded for Project A',
      clearAfterTrigger: true,
    },
  });
  const runner1 = new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'GOOGLE_MAPS_LIVE'});
  await runner1.run({snapshot: snap, gateway: gw1, repository: repo});

  const reloaded = await repo.loadWorkspaceSnapshot();
  assert.equal(reloaded.checkpoint?.batchState, 'PAUSED');
  assert.ok(reloaded.checkpoint?.pauseReason?.includes('QUOTA_EXCEEDED'));
  const completedBeforeSwitch = Object.values(reloaded.jobs).filter(
    (j) => j.status === 'COMPLETED'
  ).length;
  assert.equal(completedBeforeSwitch, 2);

  const fpBefore = reloaded.rows.map((r) => r.routeFingerprint);
  const switched = switchProviderConnection(reloaded, {
    slotId: 'SLOT_02',
    slotAlias: 'Slot Cadangan B',
    projectLabel: 'Project-B-Backup',
  });
  assert.equal(switched.preservedCompletedCount, 2);
  assert.ok(switched.reenabledJobCount >= 1);
  assert.deepEqual(
    switched.snapshot.rows.map((r) => r.routeFingerprint),
    fpBefore
  );

  const gw2 = new SimulatedLiveProxyGateway();
  const runner2 = new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'GOOGLE_MAPS_LIVE'});
  const resumed = await runner2.run({
    snapshot: switched.snapshot,
    gateway: gw2,
    repository: repo,
  });
  assert.equal(resumed.checkpoint?.batchState, 'COMPLETED');
  const totalEligibleGroups = resumed.routeGroups.filter((g) => g.isEligibleForApi).length;
  assert.equal(
    Object.values(resumed.jobs).filter(
      (j) => j.status === 'COMPLETED' || j.status === 'COMPLETED_FROM_CACHE'
    ).length,
    totalEligibleGroups
  );

  const fp1 = buildRouteFingerprint({
    normalizedOriginQuery: 'Jl. Margonda, Kota Depok',
    originPrecision: 'EXACT_ADDRESS',
    destination: DEFAULT_TRISAKTI_DESTINATION,
    orderedModeSignature: 'EXPLICIT|1:SEPEDA_MOTOR:none:TWO_WHEELER',
    departureProfile: DEFAULT_DEPARTURE_PROFILES.UNSPECIFIED_PROVIDER_DEFAULT,
    policy: DEFAULT_ROUTE_OBJECTIVE_POLICY,
  });
  assert.ok(fp1.startsWith('rfp_'));

  const now = new Date().toISOString();
  const legacyPayload = {
    schemaVersion: 'legacy-v1',
    results: {
      rfp_valid_reuse: {
        routeGroupId: 'RG-0001',
        routeFingerprint: 'rfp_valid_reuse',
        status: 'BERHASIL_GOOGLE_MAPS',
        source: 'GOOGLE_MAPS_LIVE',
        destination: DEFAULT_TRISAKTI_DESTINATION,
        totalDistanceMeters: 15200,
        calculatedAt: now,
        expiresAt: computeCacheExpiryIso(now, 25),
        policyVersion: POLICY_VERSION,
        algorithmVersion: ALGORITHM_VERSION,
        departureProfileKey: 'UNSPECIFIED_PROVIDER_DEFAULT::DEFAULT',
        segments: [],
        notes: [],
        Nama_Responden: 'PII Harus Dihapus',
      },
      legacy_old_policy: {
        routeFingerprint: 'rfp_old_pol',
        destination: DEFAULT_TRISAKTI_DESTINATION,
        totalDistanceMeters: 14100,
        calculatedAt: now,
        expiresAt: computeCacheExpiryIso(now, 20),
        policyVersion: 'v1.0-duration-first',
        algorithmVersion: 'v1.0.0',
      },
      legacy_expired: {
        routeFingerprint: 'rfp_exp',
        destination: DEFAULT_TRISAKTI_DESTINATION,
        totalDistanceMeters: 12000,
        calculatedAt: '2025-01-01T00:00:00.000Z',
        expiresAt: '2025-01-31T00:00:00.000Z',
        policyVersion: POLICY_VERSION,
        algorithmVersion: ALGORITHM_VERSION,
      },
      legacy_wrong_dest: {
        routeFingerprint: 'rfp_dest',
        destination: {placeId: 'other_campus'},
        totalDistanceMeters: 9000,
        calculatedAt: now,
        expiresAt: computeCacheExpiryIso(now, 10),
        policyVersion: POLICY_VERSION,
        algorithmVersion: ALGORITHM_VERSION,
      },
      legacy_bad_entry: {
        totalDistanceMeters: -5,
      },
    },
  };

  const legacyCheck = validateAndImportLegacyCacheJson({
    fileName: 'old_backup.json',
    jsonText: JSON.stringify(legacyPayload),
    currentSettings: resumed.settings,
  });
  assert.equal(legacyCheck.report.eligibleReuseCount, 1);
  assert.equal(legacyCheck.report.historicalOnlyCount, 1);
  assert.equal(legacyCheck.report.expiredCount, 1);
  assert.equal(legacyCheck.report.mismatchedCount, 1);
  assert.equal(legacyCheck.report.rejectedCount, 1);
  assert.equal(legacyCheck.report.piiStrippedCount, 1);
});

test('Round-Trip 6-Sheet Master Excel Export preserves exact row count, row order, raw cells, 17 output columns, blank failed distances, and anonymized copy', async () => {
  const snap = buildSnapshotFromSample();
  const runner = new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'GOOGLE_MAPS_LIVE'});
  const finished = await runner.run({
    snapshot: snap,
    gateway: new SimulatedLiveProxyGateway(),
    repository: new InMemoryWorkspaceRepository(snap),
  });

  const artifact = buildMasterResultWorkbook(finished, {anonymized: false});
  assert.equal(artifact.fileName, 'Master_Hasil_Jarak_Trisakti.xlsx');

  const reread = XLSX.read(artifact.buffer, {type: 'array'});
  assert.ok(reread.SheetNames.includes('MASTER_HASIL'));
  assert.ok(reread.SheetNames.includes('RINGKASAN'));
  assert.ok(reread.SheetNames.includes('DETAIL_RUTE'));
  assert.ok(reread.SheetNames.includes('DETAIL_SEGMEN'));
  assert.ok(reread.SheetNames.includes('AUDIT_REVIEW_86'));
  assert.ok(reread.SheetNames.includes('LOG_API'));
  assert.ok(reread.SheetNames.includes('README_METODOLOGI'));

  const outRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    reread.Sheets['MASTER_HASIL'],
    {defval: ''}
  );
  assert.equal(outRows.length, SAMPLE_MASTER_ROWS.length);

  for (let i = 0; i < SAMPLE_MASTER_ROWS.length; i++) {
    assert.equal(outRows[i]['ID_Master'], SAMPLE_MASTER_ROWS[i].ID_Master);
    assert.equal(outRows[i]['Lokasi_Asal_Mentah'], SAMPLE_MASTER_ROWS[i].Lokasi_Asal_Mentah);
    assert.equal(outRows[i]['Moda_Detail_Pergi_1'], SAMPLE_MASTER_ROWS[i].Moda_Detail_Pergi_1);
    assert.equal(outRows[i]['Moda_Detail_Pulang_1'], SAMPLE_MASTER_ROWS[i].Moda_Detail_Pulang_1);
    for (const col of MASTER_OUTPUT_COLUMNS) {
      assert.ok(col in outRows[i], `Missing output column ${col}`);
    }
  }

  const rumahRow = outRows.find((r) => r['ID_Master'] === 'TRK-008')!;
  assert.equal(rumahRow['Status_Perhitungan'], 'DILEWATI');
  assert.equal(rumahRow['Jarak_Total_km'], '');
  assert.equal(rumahRow['Jarak_Total_m'], '');

  const genericPrivRow = outRows.find((r) => r['ID_Master'] === 'TRK-012')!;
  assert.equal(genericPrivRow['Status_Perhitungan'], 'PERLU_REVIEW');
  assert.equal(genericPrivRow['Jarak_Total_km'], '');

  const anonArtifact = buildMasterResultWorkbook(finished, {anonymized: true});
  assert.equal(anonArtifact.fileName, 'Master_Hasil_Jarak_Trisakti_Anonim.xlsx');
  const anonWb = XLSX.read(anonArtifact.buffer, {type: 'array'});
  const anonRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    anonWb.Sheets['MASTER_HASIL'],
    {defval: ''}
  );
  assert.equal(anonRows.length, SAMPLE_MASTER_ROWS.length);
  assert.equal('Nama_Responden' in anonRows[0], false);
  assert.equal('Email' in anonRows[0], false);
});
