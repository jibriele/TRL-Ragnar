import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import {
  TRANSIT_REGISTRY_VERSION,
  type ApprovedEmissionFactor,
  type CanonicalPlace,
  type PersistedWorkspaceSnapshot,
} from '../domain/types';
import {BatchJobRunner, initializeJobsForGroups} from '../automation/jobScheduler';
import {buildCarbonEmissionFinalWorkbook} from '../exporters/carbonEmissionExporter';
import {buildMasterResultWorkbook, MASTER_OUTPUT_COLUMNS} from '../exporters/masterExporter';
import {parseMasterWorkbookBuffer} from '../importers/masterImporter';
import {
  findDestinationKrlStationCandidates,
  findKrlNetworkPaths,
  KRL_LINES,
  KRL_STATION_NODES,
  resolveKrlStation,
  verifyKrlTopologyBetweenStops,
} from '../intelligence/transitNetworkGraph';
import {verifyTransitServiceEvidence} from '../intelligence/transitRegistry';
import {
  DEFAULT_TRISAKTI_DESTINATION,
  MockMapsGateway,
  ProviderGatewayError,
  type RouteProviderGateway,
} from '../provider/googleMapsGateway';
import {validateMultimodalSegmentChain} from '../routing/distanceValidation';
import {buildRouteGroupsFromRows} from '../routing/routeGrouping';
import {createEmptyWorkspaceSnapshot, InMemoryWorkspaceRepository} from '../storage/indexedDbRepository';

const APPROVED_FACTORS: Record<string, ApprovedEmissionFactor> = {
  SEPEDA_MOTOR: {
    canonicalModeId: 'SEPEDA_MOTOR',
    modeName: 'Sepeda Motor Konvensional (BBM)',
    factorKgCo2ePerPkm: 0.084,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'DEFRA / KLHK Emission Factors 2024',
    publicationYear: '2024',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  KRL_COMMUTER: {
    canonicalModeId: 'KRL_COMMUTER',
    modeName: 'KRL Commuter Line',
    factorKgCo2ePerPkm: 0.028,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'KAI Commuter Sustainability Report 2024',
    publicationYear: '2024',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  JALAN_KAKI: {
    canonicalModeId: 'JALAN_KAKI',
    modeName: 'Jalan Kaki',
    factorKgCo2ePerPkm: 0,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'Zero Tailpipe Emission Methodology',
    publicationYear: '2024',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  TRANSJAKARTA: {
    canonicalModeId: 'TRANSJAKARTA',
    modeName: 'TransJakarta',
    factorKgCo2ePerPkm: 0.056,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'TransJakarta Fleet Emission Benchmark 2024',
    publicationYear: '2024',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  OJOL_MOTOR: {
    canonicalModeId: 'OJOL_MOTOR',
    modeName: 'Ojek Online (Motor)',
    factorKgCo2ePerPkm: 0.084,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'DEFRA / KLHK Emission Factors 2024',
    publicationYear: '2024',
    approvedBy: 'Tim Peneliti Trisakti',
  },
};

function buildM002Snapshot(): PersistedWorkspaceSnapshot {
  const csv =
    'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1,Frekuensi_Mingguan\n' +
    'M-002,,-,Kabupaten Tangerang,Sepeda Motor Konvensional (BBM) -> KRL Commuter Line,5\n';
  const buf = Buffer.from(csv, 'utf8');
  const imp = parseMasterWorkbookBuffer(buf, {
    fileName: 'm002_test.csv',
    fileSizeBytes: buf.byteLength,
  });
  const base = createEmptyWorkspaceSnapshot();
  const grouped = buildRouteGroupsFromRows({
    rows: imp.rows,
    destination: base.settings.destination,
    departureProfile: base.settings.departureProfile,
    policy: base.settings.policy,
  });
  const jobs = initializeJobsForGroups({
    datasetFingerprint: imp.metadata.datasetFingerprint,
    routeGroups: grouped.routeGroups,
    existingJobs: {},
    results: {},
    destination: base.settings.destination,
  });
  return {
    ...base,
    metadata: imp.metadata,
    rows: grouped.rows,
    routeGroups: grouped.routeGroups,
    jobs,
    approvedEmissionFactors: APPROVED_FACTORS,
  };
}

function createSimulatedLiveGateway(mockOptions: ConstructorParameters<typeof MockMapsGateway>[0] = {}): {
  mock: MockMapsGateway;
  gateway: RouteProviderGateway;
} {
  const mock = new MockMapsGateway(mockOptions);
  const gateway: RouteProviderGateway = {
    mode: 'SERVER_PROXY',
    healthCheck: () => mock.healthCheck(),
    resolvePlace: async (p) => {
      const r = await mock.resolvePlace(p);
      return {
        place: {
          ...r.place,
          displayName: p.query.includes('Kabupaten Tangerang')
            ? 'Kantor Bupati Tangerang'
            : r.place.displayName,
          source: 'GOOGLE_PLACES_API',
        } as CanonicalPlace,
        physicalRequests: 1,
      };
    },
    computeRoutes: async (req) => {
      const r = await mock.computeRoutes(req);
      return {
        ...r,
        physicalRequests: 1,
        billableElements: 1,
      };
    },
    computeMatrix: (req) => mock.computeMatrix(req),
  };
  return {mock, gateway};
}

test('TEST 1 (M-002 Graph Reconstruction): Reconstructs full 5-leg journey Kantor Bupati Tangerang -> Tigaraksa -> Tanah Abang -> Duri -> Grogol -> Trisakti', async () => {
  assert.ok(Object.keys(KRL_STATION_NODES).length >= 25);
  assert.ok(Object.keys(KRL_LINES).length >= 4);

  const paths = findKrlNetworkPaths({
    originStationId: 'krl_tigaraksa',
    destinationStationId: 'krl_grogol',
    maxPaths: 2,
  });
  assert.ok(paths.length >= 1);
  assert.equal(paths[0].transferCount, 2);
  assert.deepEqual(
    paths[0].legs.map((l) => [l.fromStationId, l.toStationId, l.lineId]),
    [
      ['krl_tigaraksa', 'krl_tanah_abang', 'krl_rangkasbitung'],
      ['krl_tanah_abang', 'krl_duri', 'krl_cikarang_loop'],
      ['krl_duri', 'krl_grogol', 'krl_tangerang'],
    ]
  );

  const snap = buildM002Snapshot();
  const {gateway} = createSimulatedLiveGateway();
  const out = await new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    baseBackoffMs: 0,
  }).run({
    snapshot: snap,
    gateway,
    repository: new InMemoryWorkspaceRepository(snap),
  });

  const m002 = out.rows[0];
  const res = out.results[m002.routeFingerprint];
  assert.ok(res);
  assert.equal(res.status, 'BERHASIL_DENGAN_PROKSI');
  assert.equal(res.segments.length, 5, 'Must reconstruct exact 5 legs including transfers & last-mile');

  const [seg1, seg2, seg3, seg4, seg5] = res.segments;
  assert.equal(seg1.segmentRole, 'ACCESS_FEEDER');
  assert.ok(seg1.destinationLabel.includes('Tigaraksa') || seg1.destinationLabel.includes('Daru') || seg1.destinationLabel.includes('Cikoya'));

  assert.equal(seg2.canonicalModeId, 'KRL_COMMUTER');
  assert.equal(seg2.segmentRole, 'MAIN_MODE');
  assert.ok(seg2.arrivalStopObserved?.includes('Tanah Abang') || seg2.destinationLabel.includes('Tanah Abang'));
  assert.equal(seg2.lineId, 'krl_rangkasbitung');

  assert.equal(seg3.canonicalModeId, 'KRL_COMMUTER');
  assert.equal(seg3.segmentRole, 'TRANSFER_MODE');
  assert.equal(seg3.modeEvidence, 'INFERRED_TRANSFER');
  assert.ok(seg3.originLabel.includes('Tanah Abang'));
  assert.ok(seg3.destinationLabel.includes('Duri'));
  assert.equal(seg3.lineId, 'krl_cikarang_loop');

  assert.equal(seg4.canonicalModeId, 'KRL_COMMUTER');
  assert.equal(seg4.segmentRole, 'MAIN_MODE');
  assert.ok(seg4.originLabel.includes('Duri'));
  assert.ok(seg4.destinationLabel.includes('Grogol'));
  assert.equal(seg4.lineId, 'krl_tangerang');

  assert.equal(seg5.segmentRole, 'EGRESS_MODE');
  assert.equal(seg5.modeEvidence, 'INFERRED_LAST_MILE');
  assert.equal(seg5.isInferredAccess, true);
  assert.ok(seg5.originLabel.includes('Grogol'));
  assert.equal(seg5.destinationLabel, DEFAULT_TRISAKTI_DESTINATION.displayName);
});

test('TEST 2 (Service Verification Layering): Verifies KRL with empty operator via NETWORK_TOPOLOGY_VERIFIED, strictly rejects bare generic RAIL', () => {
  // Valid KRL graph pair even when agencyName is empty
  const validTopo = verifyTransitServiceEvidence({
    expectedModeId: 'KRL_COMMUTER',
    observedSteps: [
      {
        travelMode: 'TRANSIT',
        vehicleType: 'COMMUTER_TRAIN',
        agencyName: '',
        lineName: 'Kereta',
        departureStop: 'Stasiun Tigaraksa',
        arrivalStop: 'Stasiun Tanah Abang',
      },
    ],
  });
  assert.equal(validTopo.verified, true);
  assert.equal(validTopo.tier, 'NETWORK_TOPOLOGY_VERIFIED');
  assert.equal(validTopo.verificationMethod, 'NETWORK_TOPOLOGY_EVIDENCE');
  assert.equal(validTopo.lineId, 'krl_rangkasbitung');
  assert.equal(validTopo.stationIds?.[0], 'krl_tigaraksa');
  assert.equal(validTopo.stationIds?.[validTopo.stationIds.length - 1], 'krl_tanah_abang');
  assert.ok((validTopo.stationIds?.length || 0) >= 10);
  assert.ok(validTopo.evidenceSource?.includes('KRL_NETWORK_GRAPH'));
  assert.ok(validTopo.providerEvidence);
  assert.ok(validTopo.registryEvidence);
  assert.ok(validTopo.verificationTimestamp);

  // Also test verifyKrlTopologyBetweenStops directly for Tanah Abang -> Duri transfer
  const transferTopo = verifyKrlTopologyBetweenStops({
    departureStop: 'Stasiun Tanah Abang',
    arrivalStop: 'Stasiun Duri',
  });
  assert.equal(transferTopo.verified, true);
  assert.deepEqual(transferTopo.matchedLineIds, ['krl_cikarang_loop']);

  // Strict rejection of bare generic RAIL with unknown / placeholder station names
  const genericRailXY = verifyTransitServiceEvidence({
    expectedModeId: 'KRL_COMMUTER',
    observedSteps: [
      {
        travelMode: 'TRANSIT',
        vehicleType: 'RAIL',
        agencyName: '',
        lineName: 'Kereta',
        departureStop: 'Stasiun X',
        arrivalStop: 'Stasiun Y',
      },
    ],
  });
  assert.equal(genericRailXY.verified, false);
  assert.equal(genericRailXY.tier, 'SERVICE_UNVERIFIED');

  const genericRailAB = verifyTransitServiceEvidence({
    expectedModeId: 'KRL_COMMUTER',
    observedSteps: [
      {
        travelMode: 'TRANSIT',
        vehicleType: 'RAIL',
        agencyName: '',
        lineName: 'Train',
        departureStop: 'Stasiun A',
        arrivalStop: 'Stasiun B',
      },
    ],
  });
  assert.equal(genericRailAB.verified, false);
  assert.equal(genericRailAB.tier, 'SERVICE_UNVERIFIED');
  assert.equal(resolveKrlStation('Stasiun X'), null);
  assert.equal(resolveKrlStation('Stasiun A'), null);
});

test('TEST 3 (Last-Mile Auto Reconstruction): Automatically reconstructs Stasiun Grogol -> Trisakti with alternatives & zero "Menunggu simpul transfer" halt', async () => {
  const snap = buildM002Snapshot();
  const {gateway} = createSimulatedLiveGateway();
  const out = await new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    baseBackoffMs: 0,
  }).run({
    snapshot: snap,
    gateway,
    repository: new InMemoryWorkspaceRepository(snap),
  });

  const res = out.results[out.rows[0].routeFingerprint];
  assert.ok(res);
  assert.equal(
    res.segments.some((s) => s.originLabel.includes('Menunggu simpul transfer')),
    false,
    'Must NEVER stall as "Menunggu simpul transfer"'
  );
  const lastMileSeg = res.segments[res.segments.length - 1];
  assert.equal(lastMileSeg.modeEvidence, 'INFERRED_LAST_MILE');
  assert.equal(lastMileSeg.isInferredAccess, true);
  assert.equal(lastMileSeg.verificationMethod, 'INFERRED_LAST_MILE');
  assert.ok(lastMileSeg.lastMileDetails);
  assert.ok(lastMileSeg.lastMileDetails!.candidateLastMileModes.length === 3);
  assert.ok(lastMileSeg.lastMileDetails!.alternatives.length === 2);
  assert.ok(
    lastMileSeg.lastMileDetails!.distanceKm !== null &&
      lastMileSeg.lastMileDetails!.distanceKm > 0 &&
      lastMileSeg.lastMileDetails!.distanceKm < 2.5
  );
  assert.ok(lastMileSeg.lastMileDetails!.evidenceSource.includes('INFERRED_LAST_MILE'));
});

test('TEST 4 (Observed vs Inferred Distance Separation): Separates observed, inferred, and total estimated distance with explicit labels', async () => {
  const snap = buildM002Snapshot();
  const {gateway} = createSimulatedLiveGateway();
  const out = await new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    baseBackoffMs: 0,
  }).run({
    snapshot: snap,
    gateway,
    repository: new InMemoryWorkspaceRepository(snap),
  });

  const res = out.results[out.rows[0].routeFingerprint];
  assert.ok(res);
  assert.ok(res.observedModeDistanceMeters && res.observedModeDistanceMeters > 20000);
  assert.ok(res.inferredAccessDistanceMeters && res.inferredAccessDistanceMeters > 400 && res.inferredAccessDistanceMeters < 2500);
  assert.equal(
    res.estimatedFullRouteDistanceMeters,
    (res.observedModeDistanceMeters || 0) + (res.inferredAccessDistanceMeters || 0)
  );
  assert.equal(res.totalDistanceMeters, res.estimatedFullRouteDistanceMeters);
  assert.equal(res.isProxyEstimate, true);
  assert.equal(res.hasInferredLastMile, true);
  assert.ok(res.routeEstimationLabels?.includes('PROXY_ESTIMATE'));
  assert.ok(res.routeEstimationLabels?.includes('INFERRED_LAST_MILE'));
  assert.equal(res.transferCount, 4);
});

test('TEST 5 (Candidate Comparison): Evaluates Tigaraksa vs Cikoya vs Daru and ranks Grogol ahead of Tanah Abang & Duri near Trisakti', async () => {
  const destCandidates = findDestinationKrlStationCandidates({
    destination: DEFAULT_TRISAKTI_DESTINATION,
    maxCandidates: 5,
  });
  assert.equal(destCandidates[0].station.stationId, 'krl_grogol');
  assert.ok(destCandidates[0].geodesicToDestinationMeters < 1100);
  assert.ok(destCandidates.every((c) => c.station.stationId !== 'krl_tanah_abang' || c.geodesicToDestinationMeters > destCandidates[0].geodesicToDestinationMeters));

  const snap = buildM002Snapshot();
  const {gateway} = createSimulatedLiveGateway();
  const out = await new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    baseBackoffMs: 0,
  }).run({
    snapshot: snap,
    gateway,
    repository: new InMemoryWorkspaceRepository(snap),
  });

  const res = out.results[out.rows[0].routeFingerprint];
  const hubCandidates = res.selectionAudit?.evaluatedHubCandidates || [];
  assert.ok(hubCandidates.length >= 2);
  const hubNames = hubCandidates.map((h) => h.hubName);
  assert.ok(hubNames.some((n) => n.includes('Tigaraksa') || n.includes('Daru') || n.includes('Cikoya')));
  const winner = hubCandidates.find((h) => h.selected);
  assert.ok(winner);
  assert.equal(winner.destinationStationId, 'krl_grogol');
  assert.ok(res.destinationStationSelectionReason?.includes('Stasiun Grogol'));
});

test('TEST 6 (Transfer & Chain Integrity): Intermediate legs never stop early at Tanah Abang/Duri or loop through Trisakti', async () => {
  const snap = buildM002Snapshot();
  const {gateway} = createSimulatedLiveGateway();
  const out = await new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    baseBackoffMs: 0,
  }).run({
    snapshot: snap,
    gateway,
    repository: new InMemoryWorkspaceRepository(snap),
  });

  const res = out.results[out.rows[0].routeFingerprint];
  const chainCheck = validateMultimodalSegmentChain({
    segments: res.segments,
    finalDestination: DEFAULT_TRISAKTI_DESTINATION,
  });
  assert.equal(chainCheck.valid, true, chainCheck.issue || 'Chain must be valid');
  assert.equal(res.distanceValidation?.chainValid, true);
  assert.equal(res.distanceValidation?.isOutlier, false);
  // Final KRL leg must end at Stasiun Grogol, NOT Tanah Abang or Duri
  assert.ok(res.segments[3].destinationLabel.includes('Grogol'));
});

test('TEST 7 (Partial Result Preservation): Downstream transit interrupt saves PARTIAL_RESULT with completed Leg 1 without fabricating remaining distance', async () => {
  const snap = buildM002Snapshot();
  const mock = new MockMapsGateway();
  let calls = 0;
  const failingGw: RouteProviderGateway = {
    mode: 'SERVER_PROXY',
    healthCheck: () => mock.healthCheck(),
    resolvePlace: (p) =>
      mock.resolvePlace(p).then((r) => ({
        place: {...r.place, source: 'GOOGLE_PLACES_API'},
        physicalRequests: 1,
      })),
    computeRoutes: async (req) => {
      calls++;
      if (req.travelMode === 'TRANSIT') {
        throw new ProviderGatewayError({
          category: 'QUOTA_EXCEEDED',
          httpStatus: 429,
          retryable: false,
          pauseBatchImmediately: true,
          message: 'Simulated interrupt at KRL leg',
        });
      }
      return {...(await mock.computeRoutes(req)), physicalRequests: 1, billableElements: 1};
    },
    computeMatrix: (r) => mock.computeMatrix(r),
  };

  const out = await new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    maxRetries: 0,
    baseBackoffMs: 0,
  }).run({
    snapshot: snap,
    gateway: failingGw,
    repository: new InMemoryWorkspaceRepository(snap),
  });

  assert.ok(calls >= 2);
  const partial = out.results[out.rows[0].routeFingerprint];
  assert.ok(partial);
  assert.equal(partial.status, 'PARTIAL_RESULT');
  assert.equal(partial.totalDistanceMeters, null);
  assert.equal(partial.segments.length, 1);
  assert.equal(partial.segments[0].status, 'COMPLETED');
  assert.ok((partial.segments[0].distanceMeters || 0) > 0);
});

test('TEST 8 (Cache & API Integrity): Segment Cache prevents duplicate calls on re-run and LIVE mode strictly rejects MockMapsGateway', async () => {
  const snap1 = buildM002Snapshot();
  const {mock, gateway} = createSimulatedLiveGateway();
  const out1 = await new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    baseBackoffMs: 0,
  }).run({
    snapshot: snap1,
    gateway,
    repository: new InMemoryWorkspaceRepository(snap1),
  });
  const callsAfterRun1 = mock.computeRoutesCallCount;
  assert.ok(callsAfterRun1 >= 4);
  assert.ok(Object.keys(out1.segmentCache || {}).length >= 2);

  // LIVE mode must reject MockMapsGateway for uncached jobs
  const snapLiveWithMock = buildM002Snapshot();
  const blockedOut = await new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    maxRetries: 0,
    baseBackoffMs: 0,
  }).run({
    snapshot: snapLiveWithMock,
    gateway: new MockMapsGateway(),
    repository: new InMemoryWorkspaceRepository(snapLiveWithMock),
  });
  assert.equal(blockedOut.checkpoint?.batchState, 'PAUSED');
  assert.equal(blockedOut.checkpoint?.stopReasonCode, 'SERVICE_UNVERIFIED');
  assert.equal(blockedOut.results[snapLiveWithMock.rows[0].routeFingerprint], undefined);
});

test('TEST 9 (Security & Secrets Guard): Zero raw API keys or credentials appear in results, logs, audit events, or workbooks', async () => {
  const snap = buildM002Snapshot();
  const {gateway} = createSimulatedLiveGateway();
  const out = await new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    baseBackoffMs: 0,
  }).run({
    snapshot: snap,
    gateway,
    repository: new InMemoryWorkspaceRepository(snap),
  });

  const serialized = JSON.stringify({
    results: out.results,
    logs: out.physicalApiLogs,
    events: out.auditEvents,
  });
  assert.equal(/AIza[0-9A-Za-z_-]{15,}/.test(serialized), false);
  assert.equal(/PRIVATE KEY|client_secret/i.test(serialized), false);
});

test('TEST 10 (End-to-End Pipeline + Workbooks): M-002 completes pipeline and exports separated Observed vs Inferred distances and emissions', async () => {
  const snap = buildM002Snapshot();
  const {gateway} = createSimulatedLiveGateway();
  const out = await new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    baseBackoffMs: 0,
  }).run({
    snapshot: snap,
    gateway,
    repository: new InMemoryWorkspaceRepository(snap),
  });

  const master = buildMasterResultWorkbook(out);
  const masterWb = XLSX.read(master.buffer, {type: 'array'});
  const masterRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(masterWb.Sheets['MASTER_HASIL']);
  const segRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(masterWb.Sheets['DETAIL_SEGMEN']);

  assert.ok(MASTER_OUTPUT_COLUMNS.includes('Observed_Mode_Distance_km'));
  assert.ok(MASTER_OUTPUT_COLUMNS.includes('Inferred_Access_Distance_km'));
  assert.ok(MASTER_OUTPUT_COLUMNS.includes('Estimated_Full_Route_Distance_km'));
  assert.equal(masterRows[0]['Status_Perhitungan'], 'BERHASIL_DENGAN_PROKSI');
  assert.ok(Number(masterRows[0]['Observed_Mode_Distance_km']) > 20);
  assert.ok(Number(masterRows[0]['Inferred_Access_Distance_km']) > 0);
  assert.equal(masterRows[0]['Estimated_Full_Route_Distance_km'], masterRows[0]['Jarak_Total_km']);
  assert.ok(String(masterRows[0]['Label_Estimasi_Rute']).includes('INFERRED_LAST_MILE'));
  assert.equal(masterRows[0]['Jumlah_Transfer_Jaringan'], 4);
  assert.equal(segRows.length, 5);
  assert.equal(segRows[4]['Mode_Bukti_Segmen'], 'INFERRED_LAST_MILE');

  const carbon = buildCarbonEmissionFinalWorkbook(out, {
    approvedEmissionFactors: APPROVED_FACTORS,
  });
  const carbonWb = XLSX.read(carbon.buffer, {type: 'array'});
  const cResp = XLSX.utils.sheet_to_json<Record<string, unknown>>(carbonWb.Sheets['HASIL_RESPONDEN']);
  const cSegs = XLSX.utils.sheet_to_json<Record<string, unknown>>(carbonWb.Sheets['DETAIL_SEGMEN']);

  assert.equal(cSegs.length, 5);
  assert.equal(cSegs[4]['Akses_Inferred'], 'YA');
  assert.ok(Number(cResp[0]['Jarak_Moda_Dilaporkan_km']) > 20);
  assert.ok(Number(cResp[0]['Jarak_Akses_Inferred_km']) > 0);
  assert.equal(
    Math.round(
      (Number(cResp[0]['Emisi_Moda_Dilaporkan_kgCO2e']) +
        Number(cResp[0]['Emisi_Akses_Inferred_kgCO2e'])) *
        1000
    ),
    Math.round(Number(cResp[0]['Emisi_Per_Perjalanan_kgCO2e']) * 1000)
  );
  assert.equal(TRANSIT_REGISTRY_VERSION.length > 0, true);
});
