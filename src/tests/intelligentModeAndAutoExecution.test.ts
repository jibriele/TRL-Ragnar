import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as XLSX from 'xlsx';
import {
  BatchJobRunner,
  classifyRespondentQueueStatus,
  initializeJobsForGroups,
  rebuildQueueAndCheckpoint,
} from '../automation/jobScheduler';
import type {
  ApprovedEmissionFactor,
  CanonicalPlace,
  NonSecretAppSettings,
  OriginPrecisionClass,
  PersistedWorkspaceSnapshot,
} from '../domain/types';
import {buildCarbonEmissionFinalWorkbook} from '../exporters/carbonEmissionExporter';
import {resolveRowExportOutput} from '../exporters/masterExporter';
import {parseMasterWorkbookBuffer} from '../importers/masterImporter';
import {parseRespondentModePlan} from '../intelligence/modeParser';
import {
  MockMapsGateway,
  type ComputeRoutesRequest,
  type ComputeRoutesResponse,
  type MockGatewayOptions,
  type RouteProviderGateway,
} from '../provider/googleMapsGateway';
import {buildRouteGroupsFromRows} from '../routing/routeGrouping';
import {
  InMemoryWorkspaceRepository,
  createEmptyWorkspaceSnapshot,
} from '../storage/indexedDbRepository';

class SimulatedLiveProxyGateway implements RouteProviderGateway {
  public readonly mode = 'SERVER_PROXY' as const;
  private readonly inner: MockMapsGateway;

  constructor(options: MockGatewayOptions = {}) {
    this.inner = new MockMapsGateway(options);
  }

  async healthCheck() {
    return {
      mode: 'SERVER_PROXY' as const,
      proxyConfigured: true,
      liveVerified: true,
      projectLabel: 'Test-Mode-Execution-Proxy',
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
        placeId: `ChIJ_live_${res.place.placeId}`,
        source: 'GOOGLE_PLACES_API',
      },
      physicalRequests: 1,
    };
  }

  async computeRoutes(request: ComputeRoutesRequest): Promise<ComputeRoutesResponse> {
    const res = await this.inner.computeRoutes(request);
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

const APPROVED_TEST_FACTORS: Record<string, ApprovedEmissionFactor> = {
  SEPEDA_MOTOR: {
    canonicalModeId: 'SEPEDA_MOTOR',
    modeName: 'Sepeda Motor',
    factorKgCo2ePerPkm: 0.084,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'DEFRA/IPCC Test Reference 2024',
    publicationYear: '2024',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  OJOL_MOTOR: {
    canonicalModeId: 'OJOL_MOTOR',
    modeName: 'Ojek Online (Ojol)',
    factorKgCo2ePerPkm: 0.089,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'DEFRA/IPCC Test Reference 2024',
    publicationYear: '2024',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  KRL_COMMUTER: {
    canonicalModeId: 'KRL_COMMUTER',
    modeName: 'KRL Commuter Line',
    factorKgCo2ePerPkm: 0.028,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'KAI/IPCC Test Reference 2024',
    publicationYear: '2024',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  MRT_JAKARTA: {
    canonicalModeId: 'MRT_JAKARTA',
    modeName: 'MRT Jakarta',
    factorKgCo2ePerPkm: 0.024,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'MRT Jakarta Sustainability Reference 2024',
    publicationYear: '2024',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  TRANSJAKARTA: {
    canonicalModeId: 'TRANSJAKARTA',
    modeName: 'TransJakarta',
    factorKgCo2ePerPkm: 0.045,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'TransJakarta BRT Reference 2024',
    publicationYear: '2024',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  MIKROTRANS: {
    canonicalModeId: 'MIKROTRANS',
    modeName: 'Mikrotrans / JakLingko',
    factorKgCo2ePerPkm: 0.062,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'JakLingko Reference 2024',
    publicationYear: '2024',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  JALAN_KAKI: {
    canonicalModeId: 'JALAN_KAKI',
    modeName: 'Jalan Kaki',
    factorKgCo2ePerPkm: 0,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'Zero Emission Non-Motorized 2024',
    publicationYear: '2024',
    approvedBy: 'Tim Peneliti Trisakti',
  },
};

function makeSettings(): NonSecretAppSettings {
  return {
    ...createEmptyWorkspaceSnapshot().settings,
    providerConnectionVersion: 1,
    activeSlotId: 'SLOT_01',
    providerProjectScopeLabel: 'Trisakti-Test-Slot',
    maxConcurrency: 3,
    exportAnonymizedCopy: false,
  };
}

function buildSnapshotFromCases(
  cases: Array<{
    id: string;
    origin: string;
    kecamatan: string;
    kota: string;
    modeRaw: string;
  }>
): PersistedWorkspaceSnapshot {
  const settings = makeSettings();
  const sheetRows = cases.map((c) => ({
    ID_Master: c.id,
    Lokasi_Asal_Mentah: c.origin,
    Kecamatan_Teridentifikasi: c.kecamatan,
    Kota_Kabupaten_Teridentifikasi: c.kota,
    Moda_Utama_Terstandar: '',
    Moda_Detail_Pergi_1: c.modeRaw,
    Moda_Transit_Pergi_2_sd_5: '',
  }));
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(sheetRows);
  XLSX.utils.book_append_sheet(wb, ws, 'MASTER');
  const buf = new Uint8Array(XLSX.write(wb, {type: 'array', bookType: 'xlsx'}) as ArrayBuffer);

  const parsed = parseMasterWorkbookBuffer(buf, {
    fileName: 'cases_a_to_h.xlsx',
    fileSizeBytes: buf.byteLength,
  });
  const grouped = buildRouteGroupsFromRows({
    rows: parsed.rows,
    destination: settings.destination,
    departureProfile: settings.departureProfile,
    policy: settings.policy,
  });
  const jobs = initializeJobsForGroups({
    datasetFingerprint: parsed.metadata.datasetFingerprint,
    routeGroups: grouped.routeGroups,
    existingJobs: {},
    results: {},
    destination: settings.destination,
  });
  const base = createEmptyWorkspaceSnapshot(settings);
  base.approvedEmissionFactors = APPROVED_TEST_FACTORS;
  return rebuildQueueAndCheckpoint({
    ...base,
    metadata: parsed.metadata,
    rows: grouped.rows,
    routeGroups: grouped.routeGroups,
    jobs,
  });
}

test('BAGIAN 10 Cases A-H: Role separation, auto-queuing, full route execution, zero double-counting, and per-segment emissions', async () => {
  const cases = [
    {
      id: 'CASE-A',
      origin: 'Perumahan Depok Jaya, Pancoran Mas',
      kecamatan: 'Pancoran Mas',
      kota: 'Kota Depok',
      modeRaw: 'Sepeda Motor -> KRL -> Sepeda Motor',
    },
    {
      id: 'CASE-B',
      origin: 'Jalan RS Fatmawati Raya No. 20, Cilandak',
      kecamatan: 'Cilandak',
      kota: 'Jakarta Selatan',
      modeRaw: 'Ojek Online -> MRT -> Ojek Online',
    },
    {
      id: 'CASE-C',
      origin: 'Komplek Bekasi Jaya Indah, Bekasi Timur',
      kecamatan: 'Bekasi Timur',
      kota: 'Kota Bekasi',
      modeRaw: 'Motor -> KRL -> TransJakarta -> Ojol',
    },
    {
      id: 'CASE-D',
      origin: 'Jalan Raya Kebayoran Lama No. 18, Kebayoran Lama',
      kecamatan: 'Kebayoran Lama',
      kota: 'Jakarta Selatan',
      modeRaw: 'Mikrotrans -> TransJakarta -> Motor',
    },
    {
      id: 'CASE-E',
      origin: 'Jalan Margonda Raya No. 100, Beji',
      kecamatan: 'Beji',
      kota: 'Kota Depok',
      modeRaw: 'KRL -> Motor -> Jalan Kaki',
    },
    {
      id: 'CASE-F',
      origin: 'Jalan Tanjung Duren Barat, Grogol Petamburan',
      kecamatan: 'Grogol Petamburan',
      kota: 'Jakarta Barat',
      modeRaw: 'Motor saja',
    },
    {
      id: 'CASE-G',
      origin: 'Jalan Kemanggisan Utama, Palmerah',
      kecamatan: 'Palmerah',
      kota: 'Jakarta Barat',
      modeRaw: 'Motor | KRL',
    },
    {
      id: 'CASE-H',
      origin: 'Jalan Panjang Arteri Kelapa Dua, Kebon Jeruk',
      kecamatan: 'Kebon Jeruk',
      kota: 'Jakarta Barat',
      modeRaw: 'Mikrotrans / JakLingko / Angkot Reguler -> TransJakarta',
    },
  ];

  const initialSnap = buildSnapshotFromCases(cases);
  assert.equal(initialSnap.checkpoint?.queueCounts?.QUEUED, 8);
  assert.equal(initialSnap.checkpoint?.queueCounts?.CLASSIFIED_READY, 0);
  assert.equal(initialSnap.checkpoint?.nextPendingRespondentId, 'CASE-F');

  const runner = new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    baseBackoffMs: 0,
    batchSize: 25,
  });
  const finished = await runner.run({
    snapshot: initialSnap,
    gateway: new SimulatedLiveProxyGateway({delayMs: 0}),
    repository: new InMemoryWorkspaceRepository(initialSnap),
  });

  assert.equal(finished.checkpoint?.batchState, 'COMPLETED');
  assert.equal(finished.checkpoint?.pendingJobs, 0);
  assert.equal(finished.checkpoint?.queueCounts?.COMPLETED_VALID, 8);

  const byId = new Map(finished.rows.map((r) => [r.respondentId, r]));

  // Case A: Sepeda Motor -> KRL -> Sepeda Motor
  const rowA = byId.get('CASE-A')!;
  const resA = finished.results[rowA.routeFingerprint];
  assert.equal(rowA.modePlan.private_feeder_mode, 'Sepeda Motor');
  assert.equal(rowA.modePlan.main_mode, 'KRL Commuter Line');
  assert.equal(rowA.modePlan.private_egress_mode, 'Sepeda Motor');
  assert.equal(rowA.modePlan.main_mode_category, 'ANGKUTAN_UMUM_MASSAL');
  assert.equal(rowA.modePlan.mainModeGroupLabel, 'Angkutan Umum Massal');
  assert.deepEqual(
    rowA.modePlan.segments.map((s) => s.granularRole),
    ['PRIVATE_FEEDER', 'PUBLIC_TRANSPORT_TRUNK', 'PRIVATE_EGRESS']
  );
  assert.equal(resA.status, 'BERHASIL_GOOGLE_MAPS');
  assert.equal(resA.segments.length, 3);
  assert.equal(
    resA.totalDistanceMeters,
    resA.segments.reduce((acc, s) => acc + (s.distanceMeters || 0), 0)
  );

  // Case B: Ojek Online -> MRT -> Ojek Online
  const rowB = byId.get('CASE-B')!;
  const resB = finished.results[rowB.routeFingerprint];
  assert.equal(rowB.modePlan.private_feeder_mode, 'Ojek Online (Ojol)');
  assert.equal(rowB.modePlan.main_mode, 'MRT Jakarta');
  assert.equal(rowB.modePlan.private_egress_mode, 'Ojek Online (Ojol)');
  assert.equal(resB.status, 'BERHASIL_GOOGLE_MAPS');
  assert.equal(resB.segments.length, 3);
  assert.ok(rowB.modePlan.segments[0].networkProxyNote?.includes('TWO_WHEELER'));

  // Case C: Motor -> KRL -> TransJakarta -> Ojol
  const rowC = byId.get('CASE-C')!;
  const resC = finished.results[rowC.routeFingerprint];
  assert.equal(rowC.modePlan.private_feeder_mode, 'Sepeda Motor');
  assert.deepEqual(rowC.modePlan.public_transport_chain, ['KRL Commuter Line', 'TransJakarta']);
  assert.equal(rowC.modePlan.public_transport_trunk_mode, 'KRL Commuter Line');
  assert.equal(rowC.modePlan.public_transport_transfer_mode, 'TransJakarta');
  assert.equal(rowC.modePlan.private_egress_mode, 'Ojek Online (Ojol)');
  assert.equal(rowC.modePlan.mainModeGroupLabel, 'ANGKUTAN UMUM MULTIMODA');
  assert.equal(rowC.modePlan.isMultimodalPublicTransport, true);
  assert.equal(resC.status, 'BERHASIL_GOOGLE_MAPS');
  assert.equal(resC.segments.length, 4);
  assert.equal(
    resC.totalDistanceMeters,
    resC.segments.reduce((acc, s) => acc + (s.distanceMeters || 0), 0)
  );

  // Case D: Mikrotrans -> TransJakarta -> Motor (Mikrotrans preserved as PUBLIC_TRANSPORT_FEEDER)
  const rowD = byId.get('CASE-D')!;
  const resD = finished.results[rowD.routeFingerprint];
  assert.equal(rowD.modePlan.private_feeder_mode, null);
  assert.equal(rowD.modePlan.public_transport_feeder_mode, 'Mikrotrans');
  assert.deepEqual(rowD.modePlan.public_transport_chain, [
    'Mikrotrans',
    'TransJakarta',
  ]);
  assert.equal(rowD.modePlan.private_egress_mode, 'Sepeda Motor');
  assert.deepEqual(
    rowD.modePlan.segments.map((s) => s.granularRole),
    ['PUBLIC_TRANSPORT_FEEDER', 'PUBLIC_TRANSPORT_TRUNK', 'PRIVATE_EGRESS']
  );
  assert.equal(resD.status, 'BERHASIL_GOOGLE_MAPS');
  assert.equal(resD.segments.length, 3);

  // Case E: KRL -> Motor -> Jalan Kaki (must pass loop validation without >150m Trisakti false positive)
  const rowE = byId.get('CASE-E')!;
  const resE = finished.results[rowE.routeFingerprint];
  assert.equal(rowE.modePlan.public_transport_trunk_mode, 'KRL Commuter Line');
  assert.equal(rowE.modePlan.private_egress_mode, 'Sepeda Motor -> Jalan Kaki');
  assert.equal(resE.status, 'BERHASIL_GOOGLE_MAPS');
  assert.equal(resE.distanceValidation?.chainValid, true);
  assert.equal(resE.segments.length, 3);

  // Case F: Motor saja
  const rowF = byId.get('CASE-F')!;
  const resF = finished.results[rowF.routeFingerprint];
  assert.equal(rowF.modePlan.main_mode, 'Sepeda Motor');
  assert.equal(rowF.modePlan.access_mode, null);
  assert.equal(rowF.modePlan.egress_mode, null);
  assert.equal(rowF.modePlan.segments[0].granularRole, 'SINGLE_MAIN_MODE');
  assert.equal(resF.status, 'BERHASIL_GOOGLE_MAPS');

  // Case G: Motor | KRL (pipe alternative picks first option, never splits sequentially)
  const rowG = byId.get('CASE-G')!;
  const resG = finished.results[rowG.routeFingerprint];
  assert.ok(rowG.modePlan.pipePolicyNote);
  assert.equal(rowG.modePlan.main_mode, 'Sepeda Motor');
  assert.deepEqual(rowG.modePlan.unselectedPipeAlternatives, ['KRL']);
  assert.equal(resG.status, 'BERHASIL_GOOGLE_MAPS');

  // Case H: Mikrotrans / JakLingko / Angkot Reguler -> TransJakarta (synonym '/' group kept as 1 public feeder leg)
  const rowH = byId.get('CASE-H')!;
  const resH = finished.results[rowH.routeFingerprint];
  assert.equal(rowH.modePlan.decisionCategory, 'EXPLICIT');
  assert.equal(rowH.modePlan.segments.length, 2);
  assert.equal(rowH.modePlan.segments[0].granularRole, 'PUBLIC_TRANSPORT_FEEDER');
  assert.equal(rowH.modePlan.segments[1].granularRole, 'PUBLIC_TRANSPORT_TRUNK');
  assert.equal(rowH.modePlan.isMultimodalPublicTransport, true);
  assert.equal(resH.status, 'BERHASIL_GOOGLE_MAPS');

  // Verify Audit / Export 15-field resolution + Carbon Emission per-segment factor separation
  const outC = resolveRowExportOutput({
    row: rowC,
    group: finished.routeGroups.find((g) => g.routeGroupId === rowC.routeGroupId) || null,
    result: resC,
    job: finished.jobs[rowC.routeGroupId] || null,
  });
  assert.equal(outC.queueStatus, 'COMPLETED_VALID');
  assert.ok(String(outC.outputFields.Stasiun_Halte_Keberangkatan).length > 0);
  assert.ok(String(outC.outputFields.Stasiun_Halte_Kedatangan).length > 0);

  const carbon = buildCarbonEmissionFinalWorkbook(finished, {
    approvedEmissionFactors: APPROVED_TEST_FACTORS,
  });
  assert.equal(carbon.summary.validRespondents, 8);
  assert.equal(carbon.summary.respondentsWithCalculatedEmission, 8);
});

test('BAGIAN 6 Queue Rebuilder fixes "Tidak ada antrean" when eligible rows exist with null checkpoint', () => {
  const settings = makeSettings();
  const base = buildSnapshotFromCases([
    {
      id: 'Q-001',
      origin: 'Perumahan Depok Jaya, Pancoran Mas',
      kecamatan: 'Pancoran Mas',
      kota: 'Kota Depok',
      modeRaw: 'Motor -> KRL',
    },
    {
      id: 'Q-002',
      origin: 'Rumah',
      kecamatan: '',
      kota: '',
      modeRaw: 'Motor saja',
    },
    {
      id: 'Q-003',
      origin: 'Jalan Tanjung Duren Barat',
      kecamatan: 'Grogol Petamburan',
      kota: 'Jakarta Barat',
      modeRaw: 'Motor / Mobil',
    },
  ]);

  // Simulate broken pre-fix state where checkpoint was null and jobs map was cleared
  const brokenSnap: PersistedWorkspaceSnapshot = {
    ...base,
    jobs: {},
    checkpoint: null,
  };

  // Even before rebuild, resolveRowExportOutput detects CLASSIFIED_READY -> never misleads user as completed
  const preOut = resolveRowExportOutput({
    row: brokenSnap.rows[0],
    group: brokenSnap.routeGroups[0],
    result: null,
    job: null,
  });
  assert.equal(preOut.queueStatus, 'ROUTE_READY');

  // Rebuild queue & checkpoint automatically promotes Q-001 to QUEUED and sets nextPendingRespondentId
  const fixedSnap = rebuildQueueAndCheckpoint(brokenSnap);
  assert.ok(fixedSnap.checkpoint);
  assert.equal(fixedSnap.checkpoint.pendingJobs, 1);
  assert.equal(fixedSnap.checkpoint.nextPendingRespondentId, 'Q-001');
  assert.equal(fixedSnap.checkpoint.queueCounts?.QUEUED, 1);
  assert.equal(fixedSnap.checkpoint.queueCounts?.SKIPPED_INVALID_ORIGIN, 1);
  assert.equal(fixedSnap.checkpoint.queueCounts?.REVIEW_REQUIRED, 1);
  assert.equal(
    classifyRespondentQueueStatus({
      row: fixedSnap.rows[0],
      group: fixedSnap.routeGroups[0],
      job: fixedSnap.jobs[fixedSnap.rows[0].routeGroupId],
      result: null,
    }),
    'QUEUED'
  );

  // Confirm slash conflict remains AMBIGUOUS while local-feeder slash is allowed
  const slashLocal = parseRespondentModePlan({
    modeOutbound1Raw: 'Mikrotrans / JakLingko / Angkot Reguler -> TransJakarta',
  });
  const slashConflict = parseRespondentModePlan({
    modeOutbound1Raw: 'Motor / Mobil',
  });
  assert.equal(slashLocal.decisionCategory, 'EXPLICIT');
  assert.equal(slashConflict.decisionCategory, 'AMBIGUOUS');
  assert.ok(settings);
});

test('Real 793-respondent Trisakti CSV auto-queues remaining rows, preserves 345 COMPLETED_VALID results, and finishes across batches in one run', async () => {
  const csvPath = path.resolve(process.cwd(), 'public/assets/aistudio/MAPPING_RESPONDEN_884f4f57.csv');
  const buf = fs.readFileSync(csvPath);
  const settings = makeSettings();

  const parsed = parseMasterWorkbookBuffer(buf, {
    fileName: 'MAPPING_RESPONDEN_884f4f57.csv',
    fileSizeBytes: buf.byteLength,
  });
  assert.equal(parsed.rows.length, 793);

  const grouped = buildRouteGroupsFromRows({
    rows: parsed.rows,
    destination: settings.destination,
    departureProfile: settings.departureProfile,
    policy: settings.policy,
  });

  // Pre-seed the first 345 eligible rows' groups as COMPLETED_VALID (simulating existing valid progress)
  const preResults: PersistedWorkspaceSnapshot['results'] = {};
  const seededGroups = new Set<string>();
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 25 * 86400 * 1000).toISOString();
  let completedValidRespondentsTarget = 0;

  for (const row of grouped.rows) {
    if (completedValidRespondentsTarget >= 345) break;
    const grp = grouped.routeGroups.find((g) => g.routeGroupId === row.routeGroupId);
    if (!grp || !grp.isEligibleForApi) continue;
    completedValidRespondentsTarget++;
    if (seededGroups.has(grp.routeFingerprint)) continue;
    seededGroups.add(grp.routeFingerprint);
    preResults[grp.routeFingerprint] = {
      routeGroupId: grp.routeGroupId,
      routeFingerprint: grp.routeFingerprint,
      status: grp.geoResolution.isProxy ? 'BERHASIL_DENGAN_PROKSI' : 'BERHASIL_GOOGLE_MAPS',
      source: 'GOOGLE_MAPS_LIVE',
      resolvedOrigin: {
        placeId: `seed_place_${grp.routeGroupId}`,
        displayName: grp.geoResolution.normalizedQuery || grp.routeGroupId,
        formattedAddress: grp.geoResolution.normalizedQuery || grp.routeGroupId,
        lat: -6.21,
        lng: 106.82,
        precision: grp.geoResolution.precisionClass,
        source: 'GOOGLE_PLACES_API',
        retrievedAt: nowIso,
        expiresAt,
      },
      destination: settings.destination,
      totalDistanceMeters: 12450,
      totalDistanceKm: 12.45,
      transitDistanceMeters: grp.modePlan.isMultimodal ? 9500 : 0,
      walkingDistanceMeters: 300,
      durationSecondsInfoOnly: 1800,
      segments: [],
      selectionAudit: null,
      calculatedAt: nowIso,
      expiresAt,
      policyVersion: settings.policy.policyVersion,
      algorithmVersion: 'v3.2.0',
      providerSchemaVersion: 'gmp-routes-v2-places-v1',
      cacheSchemaVersion: 'cache-v2',
      transitRegistryVersion: 'jabodetabek-transit-2026-12-02',
      departureProfileKey: grp.departureProfileKey,
      humanReason: 'Valid hasil sebelumnya (simulasi 345 valid).',
      notes: [],
    };
  }

  const base = createEmptyWorkspaceSnapshot(settings);
  const initial = rebuildQueueAndCheckpoint({
    ...base,
    metadata: parsed.metadata,
    rows: grouped.rows,
    routeGroups: grouped.routeGroups,
    results: preResults,
  });

  const qCounts = initial.checkpoint!.queueCounts!;
  const initialOfficialCompleted = qCounts.COMPLETED_VALID + qCounts.COMPLETED_PROXY_ESTIMATE;
  assert.ok(initialOfficialCompleted >= 345, 'Pre-existing valid respondents must be preserved');
  assert.equal(qCounts.CLASSIFIED_READY, 0, 'No eligible row may remain stuck outside QUEUED');
  assert.equal(qCounts.ROUTE_READY, 0, 'All eligible rows must auto-enter QUEUED');
  assert.ok(qCounts.QUEUED > 0, 'Remaining eligible rows must auto-enter QUEUED');
  assert.ok(initial.checkpoint!.pendingJobs > 0);
  assert.ok(initial.checkpoint!.nextPendingRespondentId);

  const preSeededFingerprints = new Set(Object.keys(preResults));
  const runner = new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    baseBackoffMs: 0,
    batchSize: 25,
  });
  const finalSnap = await runner.run({
    snapshot: initial,
    gateway: new SimulatedLiveProxyGateway({delayMs: 0}),
    repository: new InMemoryWorkspaceRepository(initial),
  });

  // Verify pre-existing 345+ results were NEVER overwritten or recalculated
  for (const fp of preSeededFingerprints) {
    assert.equal(
      finalSnap.results[fp]?.humanReason,
      'Valid hasil sebelumnya (simulasi 345 valid).',
      `Pre-existing COMPLETED_VALID fingerprint ${fp} must not be recalculated`
    );
  }

  assert.equal(finalSnap.checkpoint?.batchState, 'COMPLETED');
  assert.equal(finalSnap.checkpoint?.pendingJobs, 0);
  assert.equal(finalSnap.checkpoint?.queueCounts?.QUEUED, 0);
  assert.equal(finalSnap.checkpoint?.queueCounts?.ROUTE_READY, 0);
  assert.equal(finalSnap.checkpoint?.queueCounts?.CLASSIFIED_READY, 0);
  const finalOfficialCompleted =
    (finalSnap.checkpoint?.queueCounts?.COMPLETED_VALID || 0) +
    (finalSnap.checkpoint?.queueCounts?.COMPLETED_PROXY_ESTIMATE || 0);
  assert.ok(
    finalOfficialCompleted > initialOfficialCompleted,
    'Previously queued respondents should advance to COMPLETED_VALID / COMPLETED_PROXY_ESTIMATE in a single automatic run'
  );
});
