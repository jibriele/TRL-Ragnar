import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import {
  parseRespondentModePlan,
  formatMainModeCategoryLabel,
  formatSegmentRoleLabel,
} from '../intelligence/modeParser';
import {parseMasterWorkbookBuffer} from '../importers/masterImporter';
import {buildRouteGroupsFromRows} from '../routing/routeGrouping';
import {
  DEFAULT_DEPARTURE_PROFILES,
  DEFAULT_ROUTE_OBJECTIVE_POLICY,
  sumSegmentDistancesStrictly,
} from '../routing/routePolicy';
import {
  DEFAULT_TRISAKTI_DESTINATION,
  MockMapsGateway,
  executeMultimodalSequence,
  type ComputeRoutesRequest,
  type ComputeRoutesResponse,
  type MockGatewayOptions,
  type RouteProviderGateway,
} from '../provider/googleMapsGateway';
import {
  BatchJobRunner,
  initializeJobsForGroups,
} from '../automation/jobScheduler';
import {
  InMemoryWorkspaceRepository,
  createEmptyWorkspaceSnapshot,
  migrateWorkspaceSnapshot,
} from '../storage/indexedDbRepository';
import {
  buildMasterResultWorkbook,
  resolveRowExportOutput,
} from '../exporters/masterExporter';
import {buildCarbonEmissionFinalWorkbook} from '../exporters/carbonEmissionExporter';
import {exportPortableCheckpointWorkbook} from '../portable/portableCheckpointService';
import type {
  ApprovedEmissionFactor,
  CanonicalPlace,
  NonSecretAppSettings,
  OriginPrecisionClass,
  PersistedWorkspaceSnapshot,
} from '../domain/types';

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
      projectLabel: 'Test-Mode-Classification-Proxy',
      checkedAt: new Date().toISOString(),
      message: 'Simulated live proxy ready',
    };
  }

  async resolvePlace(params: {
    query: string;
    expectedPrecision: OriginPrecisionClass;
  }): Promise<{place: CanonicalPlace; physicalRequests: number}> {
    const res = await this.inner.resolvePlace(params);
    const livePlace: CanonicalPlace = {
      ...res.place,
      placeId: `ChIJ_live_${res.place.placeId}`,
      source: 'GOOGLE_PLACES_API',
    };
    return {place: livePlace, physicalRequests: 1};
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

function makeSettings(): NonSecretAppSettings {
  return {
    destination: DEFAULT_TRISAKTI_DESTINATION,
    departureProfile: DEFAULT_DEPARTURE_PROFILES.REPRESENTATIVE_WEEKDAY_MORNING,
    maxConcurrency: 2,
    exportAnonymizedCopy: false,
    activeSlotId: 'SLOT_01',
    providerProjectScopeLabel: 'test-mode-classification',
    providerConnectionVersion: 1,
    policy: DEFAULT_ROUTE_OBJECTIVE_POLICY,
  };
}

function makeWorkbookBuffer(rows: Array<Record<string, string | number>>): Uint8Array {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.json_to_sheet(rows);
  XLSX.utils.book_append_sheet(wb, ws, 'Master_Data_Survei');
  const arr = XLSX.write(wb, {bookType: 'xlsx', type: 'array'}) as ArrayBuffer;
  return new Uint8Array(arr);
}

function buildTestSnapshot(
  fileName: string,
  rowsData: Array<Record<string, string | number>>,
  settings = makeSettings()
): PersistedWorkspaceSnapshot {
  const buf = makeWorkbookBuffer(rowsData);
  const parsed = parseMasterWorkbookBuffer(buf, {
    fileName,
    fileSizeBytes: buf.byteLength,
  });
  const built = buildRouteGroupsFromRows({
    rows: parsed.rows,
    destination: settings.destination,
    departureProfile: settings.departureProfile,
    policy: settings.policy,
  });
  const jobs = initializeJobsForGroups({
    datasetFingerprint: parsed.metadata.datasetFingerprint,
    routeGroups: built.routeGroups,
    existingJobs: {},
    results: {},
  });
  const snap = createEmptyWorkspaceSnapshot(settings);
  snap.metadata = parsed.metadata;
  snap.rows = built.rows;
  snap.routeGroups = built.routeGroups;
  snap.jobs = jobs;
  return snap;
}

const APPROVED_TEST_FACTORS: Record<string, ApprovedEmissionFactor> = {
  SEPEDA_MOTOR: {
    canonicalModeId: 'SEPEDA_MOTOR',
    modeName: 'Sepeda Motor',
    factorKgCo2ePerPkm: 0.084,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'DEFRA/IPCC Passenger Transport Reference 2025',
    publicationYear: '2025',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  KRL_COMMUTER: {
    canonicalModeId: 'KRL_COMMUTER',
    modeName: 'KRL Commuter Line',
    factorKgCo2ePerPkm: 0.028,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'KAI Commuter / KLHK Grid Factor 2025',
    publicationYear: '2025',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  TRANSJAKARTA: {
    canonicalModeId: 'TRANSJAKARTA',
    modeName: 'TransJakarta',
    factorKgCo2ePerPkm: 0.045,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'ITDP Jakarta BRT Emission Study 2025',
    publicationYear: '2025',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  MRT_JAKARTA: {
    canonicalModeId: 'MRT_JAKARTA',
    modeName: 'MRT Jakarta',
    factorKgCo2ePerPkm: 0.024,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'MRT Jakarta Sustainability Report 2025',
    publicationYear: '2025',
    approvedBy: 'Tim Peneliti Trisakti',
  },
  JALAN_KAKI: {
    canonicalModeId: 'JALAN_KAKI',
    modeName: 'Jalan Kaki',
    factorKgCo2ePerPkm: 0,
    unit: 'kgCO2e/pkm',
    sourceCitation: 'IPCC Non-Motorized Zero Tailpipe Reference',
    publicationYear: '2025',
    approvedBy: 'Tim Peneliti Trisakti',
  },
};

test('TC-01: Motor -> KRL tidak boleh menghasilkan moda utama Motor', () => {
  const plan = parseRespondentModePlan({
    modeOutbound1Raw: 'Motor -> KRL',
    kecamatan: 'Pancoran Mas',
    kotaKabupaten: 'Kota Depok',
  });

  assert.equal(plan.access_mode, 'Sepeda Motor');
  assert.equal(plan.main_mode, 'KRL Commuter Line');
  assert.notEqual(plan.main_mode, 'Sepeda Motor');
  assert.equal(plan.primaryMainModeId, 'KRL_COMMUTER');
  assert.equal(plan.main_mode_category, 'ANGKUTAN_UMUM_MASSAL');
  assert.equal(plan.travel_pattern, 'MULTIMODA');
  assert.equal(plan.segments[0].segmentRole, 'ACCESS_FEEDER');
  assert.equal(plan.segments[1].segmentRole, 'MAIN_MODE');
  assert.equal(plan.egress_mode, null);
  assert.equal(plan.transfer_mode, null);
});

test('TC-02: Motor -> TransJakarta tidak boleh menghasilkan moda utama Motor', () => {
  const plan = parseRespondentModePlan({
    modeOutbound1Raw: 'Motor -> TransJakarta',
    kecamatan: 'Kalideres',
    kotaKabupaten: 'Jakarta Barat',
  });

  assert.equal(plan.access_mode, 'Sepeda Motor');
  assert.equal(plan.main_mode, 'TransJakarta');
  assert.notEqual(plan.main_mode, 'Sepeda Motor');
  assert.equal(plan.primaryMainModeId, 'TRANSJAKARTA');
  assert.equal(plan.main_mode_category, 'ANGKUTAN_UMUM_MASSAL');
  assert.equal(plan.travel_pattern, 'MULTIMODA');
  assert.equal(plan.segments[0].segmentRole, 'ACCESS_FEEDER');
  assert.equal(plan.segments[1].segmentRole, 'MAIN_MODE');
});

test('TC-03: Motor -> MRT -> Jalan Kaki menghasilkan moda utama MRT Jakarta dengan access & egress terpisah', () => {
  const plan = parseRespondentModePlan({
    modeOutbound1Raw: 'Motor -> MRT -> Jalan Kaki',
    kecamatan: 'Cilandak',
    kotaKabupaten: 'Jakarta Selatan',
  });

  assert.equal(plan.access_mode, 'Sepeda Motor');
  assert.equal(plan.main_mode, 'MRT Jakarta');
  assert.equal(plan.transfer_mode, null);
  assert.equal(plan.egress_mode, 'Jalan Kaki');
  assert.equal(plan.primaryMainModeId, 'MRT_JAKARTA');
  assert.equal(plan.main_mode_category, 'ANGKUTAN_UMUM_MASSAL');
  assert.equal(plan.travel_pattern, 'MULTIMODA');
  assert.deepEqual(
    plan.segments.map((s) => s.segmentRole),
    ['ACCESS_FEEDER', 'MAIN_MODE', 'EGRESS_MODE']
  );
});

test('TC-04: Motor -> KRL -> Motor menghasilkan moda utama KRL Commuter Line dengan motor di access dan egress', () => {
  const plan = parseRespondentModePlan({
    modeOutbound1Raw: 'Motor -> KRL -> Motor',
    kecamatan: 'Beji',
    kotaKabupaten: 'Kota Depok',
  });

  assert.equal(plan.access_mode, 'Sepeda Motor');
  assert.equal(plan.main_mode, 'KRL Commuter Line');
  assert.equal(plan.transfer_mode, null);
  assert.equal(plan.egress_mode, 'Sepeda Motor');
  assert.equal(plan.primaryMainModeId, 'KRL_COMMUTER');
  assert.equal(plan.main_mode_category, 'ANGKUTAN_UMUM_MASSAL');
  assert.equal(plan.travel_pattern, 'MULTIMODA');
  assert.deepEqual(
    plan.segments.map((s) => s.segmentRole),
    ['ACCESS_FEEDER', 'MAIN_MODE', 'EGRESS_MODE']
  );
});

test('TC-05: Sepeda Motor tunggal menghasilkan moda utama Sepeda Motor (tidak dipaksa angkutan umum)', () => {
  const plan = parseRespondentModePlan({
    modeOutbound1Raw: 'Sepeda Motor',
    kecamatan: 'Beji',
    kotaKabupaten: 'Kota Depok',
  });

  assert.equal(plan.access_mode, null);
  assert.equal(plan.main_mode, 'Sepeda Motor');
  assert.equal(plan.transfer_mode, null);
  assert.equal(plan.egress_mode, null);
  assert.equal(plan.primaryMainModeId, 'SEPEDA_MOTOR');
  assert.equal(plan.main_mode_category, 'KENDARAAN_PRIBADI');
  assert.equal(plan.travel_pattern, 'TUNGGAL');
  assert.equal(plan.isMultimodal, false);
  assert.equal(plan.segments.length, 1);
  assert.equal(plan.segments[0].segmentRole, 'MAIN_MODE');
});

test('TC-06: KRL -> TransJakarta -> Mikrotrans tetap menjadi ANGKUTAN UMUM MULTIMODA dengan 3 segmen berurutan', () => {
  const plan = parseRespondentModePlan({
    modeOutbound1Raw: 'KRL -> TransJakarta -> Mikrotrans',
    kecamatan: 'Pancoran Mas',
    kotaKabupaten: 'Kota Depok',
  });

  assert.equal(plan.access_mode, null);
  assert.equal(plan.egress_mode, null);
  assert.ok(plan.main_mode?.startsWith('ANGKUTAN UMUM MULTIMODA'));
  assert.ok(plan.main_mode?.includes('KRL Commuter Line'));
  assert.ok(plan.main_mode?.includes('TransJakarta'));
  assert.ok(plan.main_mode?.includes('Mikrotrans'));
  assert.equal(plan.transfer_mode, 'TransJakarta -> Mikrotrans');
  assert.equal(plan.main_mode_category, 'ANGKUTAN_UMUM_MASSAL');
  assert.equal(plan.travel_pattern, 'MULTIMODA');
  assert.deepEqual(plan.normalized_mode_chain, [
    'KRL Commuter Line',
    'TransJakarta',
    'Mikrotrans',
  ]);
  assert.deepEqual(
    plan.segments.map((s) => s.canonicalModeId),
    ['KRL_COMMUTER', 'TRANSJAKARTA', 'MIKROTRANS']
  );
  // Distinct service categories stored separately
  assert.notEqual(plan.segments[0].serviceCategory, plan.segments[1].serviceCategory);
  assert.notEqual(plan.segments[1].serviceCategory, plan.segments[2].serviceCategory);
});

test('TC-07: Motor | KRL diperlakukan sebagai alternatif (opsi pertama Motor, TUNGGAL), BUKAN perjalanan berurutan', () => {
  const plan = parseRespondentModePlan({
    modeOutbound1Raw: 'Motor | KRL',
    kecamatan: 'Beji',
    kotaKabupaten: 'Kota Depok',
  });

  assert.equal(plan.isMultimodal, false);
  assert.equal(plan.travel_pattern, 'TUNGGAL');
  assert.equal(plan.segments.length, 1);
  assert.equal(plan.main_mode, 'Sepeda Motor');
  assert.equal(plan.primaryMainModeId, 'SEPEDA_MOTOR');
  assert.equal(plan.main_mode_category, 'KENDARAAN_PRIBADI');
  assert.equal(plan.access_mode, null);
  assert.deepEqual(plan.unselectedPipeAlternatives, ['KRL']);
  assert.ok(plan.pipePolicyNote);
});

test('TC-08, TC-09 & TC-10: Sepeda Motor -> KRL Commuter Line -> TransJakarta memisahkan jarak feeder & transit, menghitung emisi per segmen tanpa double counting, dan mengekspor kolom lengkap', async () => {
  const settings = makeSettings();
  const baseSnapshot = buildTestSnapshot(
    'audit_motor_krl_tj.xlsx',
    [
      {
        ID_Master: 'AUDIT-001',
        Lokasi_Asal_Mentah: 'Perumahan Depok Jaya, Pancoran Mas',
        Kecamatan_Teridentifikasi: 'Pancoran Mas',
        Kota_Kabupaten_Teridentifikasi: 'Kota Depok',
        Moda_Utama_Terstandar: 'KRL Commuter Line',
        Moda_Detail_Pergi_1: 'Sepeda Motor',
        Moda_Transit_Pergi_2_sd_5: 'KRL Commuter Line -> TransJakarta',
        Frekuensi_Hari_Per_Minggu_Est: 5,
      },
    ],
    settings
  );

  const row = baseSnapshot.rows[0];
  // Column conflict MUST NOT trigger when Moda_Utama matches derived main_mode (KRL) even though leg 1 is Motor feeder!
  assert.equal(row.modePlan.hasColumnConflict, false);
  assert.equal(row.modePlan.raw_mode_response, 'Sepeda Motor -> KRL Commuter Line -> TransJakarta');
  assert.deepEqual(row.modePlan.normalized_mode_chain, [
    'Sepeda Motor',
    'KRL Commuter Line',
    'TransJakarta',
  ]);
  assert.equal(row.modePlan.access_mode, 'Sepeda Motor');
  assert.equal(row.modePlan.main_mode, 'KRL Commuter Line -> TransJakarta');
  assert.equal(row.modePlan.transfer_mode, 'TransJakarta');
  assert.equal(row.modePlan.egress_mode, null);
  assert.equal(row.modePlan.main_mode_category, 'ANGKUTAN_UMUM_MASSAL');
  assert.equal(row.modePlan.travel_pattern, 'MULTIMODA');
  assert.equal(row.modePlan.mode_classification_confidence, 'HIGH');
  assert.ok(row.modePlan.classification_reason.includes('pengumpan'));

  // Execute with SimulatedLiveProxyGateway in GOOGLE_MAPS_LIVE runner mode (simulating verified API responses)
  const gateway = new SimulatedLiveProxyGateway({delayMs: 1});
  const snapWithFactors: PersistedWorkspaceSnapshot = {
    ...baseSnapshot,
    approvedEmissionFactors: APPROVED_TEST_FACTORS,
  };
  const repo = new InMemoryWorkspaceRepository(snapWithFactors);
  const runner = new BatchJobRunner({resultSourceMode: 'GOOGLE_MAPS_LIVE', baseBackoffMs: 5});
  const completedSnapshot: PersistedWorkspaceSnapshot = await runner.run({
    snapshot: snapWithFactors,
    gateway,
    repository: repo,
  });

  const group = completedSnapshot.routeGroups[0];
  const res = completedSnapshot.results[group.routeFingerprint];
  assert.ok(res, 'RouteGroupResult must exist');
  assert.equal(res.status, 'BERHASIL_GOOGLE_MAPS');
  assert.equal(res.segments.length, 3);

  const [segMotor, segKrl, segTj] = res.segments;
  assert.equal(segMotor.canonicalModeId, 'SEPEDA_MOTOR');
  assert.equal(segMotor.segmentRole, 'ACCESS_FEEDER');
  assert.equal(segKrl.canonicalModeId, 'KRL_COMMUTER');
  assert.equal(segKrl.segmentRole, 'MAIN_MODE');
  assert.equal(segTj.canonicalModeId, 'TRANSJAKARTA');
  assert.equal(segTj.segmentRole, 'TRANSFER_MODE');

  // Feeder segment must go to an origin-side Depok KRL station (e.g. Stasiun KRL UI / Depok Baru), NOT jump straight to Grogol!
  assert.ok(
    (segMotor.destinationLabel.includes('Stasiun KRL Depok') ||
      segMotor.destinationLabel.includes('Stasiun KRL Universitas Indonesia')) &&
      !segMotor.destinationLabel.includes('Grogol'),
    `Expected origin-side Depok KRL station, got: ${segMotor.destinationLabel}`
  );
  assert.equal(segKrl.originLabel, segMotor.destinationLabel);
  assert.ok(segKrl.destinationLabel.includes('Grogol'));
  assert.equal(segTj.originLabel, segKrl.destinationLabel);
  assert.equal(segTj.destinationLabel, DEFAULT_TRISAKTI_DESTINATION.displayName);

  // TC-08 & TC-10: Feeder distance is separate from KRL & TJ, included in total, zero double counting
  assert.ok(segMotor.distanceMeters! > 0);
  assert.ok(segKrl.distanceMeters! > segMotor.distanceMeters!);
  assert.ok(segTj.distanceMeters! > 0);
  assert.equal(segMotor.transitDistanceMeters, 0, 'Motor feeder distance must NEVER be merged into transit distance');

  const strictSum = sumSegmentDistancesStrictly(res.segments);
  assert.equal(strictSum.isComplete, true);
  assert.equal(
    res.totalDistanceMeters,
    segMotor.distanceMeters! + segKrl.distanceMeters! + segTj.distanceMeters!,
    'Total distance must equal exact sum of seg1 + seg2 + seg3 without double counting'
  );
  assert.equal(strictSum.totalDistanceMeters, res.totalDistanceMeters);

  // Verify Master Excel Export
  const masterArtifact = buildMasterResultWorkbook(completedSnapshot);
  const masterWb = XLSX.read(masterArtifact.buffer, {type: 'array'});
  const masterRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    masterWb.Sheets['MASTER_HASIL']
  );
  assert.equal(masterRows[0]['Moda_Pengumpan_Access'], 'Sepeda Motor');
  assert.equal(masterRows[0]['Moda_Utama_Hasil'], 'KRL Commuter Line -> TransJakarta');
  assert.equal(masterRows[0]['Moda_Transfer'], 'TransJakarta');
  assert.equal(masterRows[0]['Kategori_Moda_Utama'], 'Angkutan Umum Massal');
  assert.equal(masterRows[0]['Pola_Perjalanan'], 'MULTIMODA');

  // Verify Carbon Emission Excel Export (TC-09 & TC-10)
  const carbonArtifact = buildCarbonEmissionFinalWorkbook(completedSnapshot, {
    approvedEmissionFactors: APPROVED_TEST_FACTORS,
  });
  const carbonWb = XLSX.read(carbonArtifact.buffer, {type: 'array'});
  const carbonRespondents = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    carbonWb.Sheets['HASIL_RESPONDEN']
  );
  const carbonSegments = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    carbonWb.Sheets['DETAIL_SEGMEN']
  );

  assert.equal(carbonRespondents.length, 1);
  assert.equal(carbonRespondents[0]['Moda_Utama'], 'KRL Commuter Line -> TransJakarta');
  assert.notEqual(carbonRespondents[0]['Moda_Utama'], 'Sepeda Motor');
  assert.equal(carbonRespondents[0]['Moda_Pengumpan_Access'], 'Sepeda Motor');
  assert.equal(carbonRespondents[0]['Kategori_Moda_Utama'], 'Angkutan Umum Massal');
  assert.equal(carbonSegments.length, 3);
  assert.equal(carbonSegments[0]['Peran_Moda'], formatSegmentRoleLabel('ACCESS_FEEDER'));
  assert.equal(carbonSegments[1]['Peran_Moda'], formatSegmentRoleLabel('MAIN_MODE'));
  assert.equal(carbonSegments[2]['Peran_Moda'], formatSegmentRoleLabel('TRANSFER_MODE'));

  const km1 = Number(carbonSegments[0]['Jarak_Segmen_km']);
  const km2 = Number(carbonSegments[1]['Jarak_Segmen_km']);
  const km3 = Number(carbonSegments[2]['Jarak_Segmen_km']);
  const em1 = Number(carbonSegments[0]['Emisi_Segmen_kgCO2e']);
  const em2 = Number(carbonSegments[1]['Emisi_Segmen_kgCO2e']);
  const em3 = Number(carbonSegments[2]['Emisi_Segmen_kgCO2e']);

  assert.equal(em1, Math.round(km1 * 0.084 * 10000) / 10000);
  assert.equal(em2, Math.round(km2 * 0.028 * 10000) / 10000);
  assert.equal(em3, Math.round(km3 * 0.045 * 10000) / 10000);

  const expectedTotalEmission =
    Math.round((km1 * 0.084 + km2 * 0.028 + km3 * 0.045) * 10000) / 10000;
  assert.equal(carbonRespondents[0]['Emisi_Per_Perjalanan_kgCO2e'], expectedTotalEmission);

  // Verify Portable Checkpoint Export includes new fields
  const portable = exportPortableCheckpointWorkbook(completedSnapshot);
  const portableWb = XLSX.read(portable.buffer, {type: 'array'});
  const statusRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    portableWb.Sheets['STATUS_PERHITUNGAN']
  );
  assert.equal(statusRows[0]['access_mode'], 'Sepeda Motor');
  assert.equal(statusRows[0]['main_mode'], 'KRL Commuter Line -> TransJakarta');
  assert.equal(statusRows[0]['main_mode_category'], 'ANGKUTAN_UMUM_MASSAL');

  // Verify resolved Audit Modal output model
  const auditOutput = resolveRowExportOutput({row, group, result: res});
  assert.equal(auditOutput.outputFields.Moda_Utama_Hasil, 'KRL Commuter Line -> TransJakarta');
  assert.equal(auditOutput.outputFields.Kategori_Moda_Utama, formatMainModeCategoryLabel('ANGKUTAN_UMUM_MASSAL'));
});

test('TC-11: Layanan/transfer belum terverifikasi TIDAK menurunkan moda utama ke kendaraan pribadi dan TIDAK menandai perjalanan valid', async () => {
  const settings = makeSettings();
  const baseSnapshot = buildTestSnapshot(
    'unverified_transfer.xlsx',
    [
      {
        ID_Master: 'UNVERIF-001',
        Lokasi_Asal_Mentah: 'Perumahan Depok Jaya, Pancoran Mas',
        Kecamatan_Teridentifikasi: 'Pancoran Mas',
        Kota_Kabupaten_Teridentifikasi: 'Kota Depok',
        Moda_Utama_Terstandar: 'Transportasi Umum Massal',
        Moda_Detail_Pergi_1: 'Sepeda Motor -> KRL Commuter Line -> TransJakarta',
        Moda_Transit_Pergi_2_sd_5: '',
      },
    ],
    settings
  );

  const gateway = new MockMapsGateway({delayMs: 1, forceUnverifiedTransfer: true});
  const repo = new InMemoryWorkspaceRepository(baseSnapshot);
  const runner = new BatchJobRunner({resultSourceMode: 'DRY_RUN_MOCK', baseBackoffMs: 5});
  const resultSnapshot = await runner.run({
    snapshot: baseSnapshot,
    gateway,
    repository: repo,
  });

  const row = resultSnapshot.rows[0];
  const res = resultSnapshot.results[row.routeFingerprint];
  assert.equal(res.status, 'TRANSFER_BELUM_TERVERIFIKASI');
  assert.equal(res.totalDistanceMeters, null, 'Unverified transfer must NOT claim a valid total distance');
  // Main mode MUST stay mass public transport, never downgraded to Sepeda Motor!
  assert.equal(row.modePlan.main_mode, 'KRL Commuter Line -> TransJakarta');
  assert.equal(row.modePlan.main_mode_category, 'ANGKUTAN_UMUM_MASSAL');
  assert.equal(row.modePlan.access_mode, 'Sepeda Motor');
});

test('TC-12: Rangkaian kendaraan pribadi tanpa transportasi umum (Motor -> Mobil) ditandai PERLU_REVIEW, bukan menebak feeder', () => {
  const plan = parseRespondentModePlan({
    modeOutbound1Raw: 'Sepeda Motor -> Mobil Pribadi',
    kecamatan: 'Beji',
    kotaKabupaten: 'Kota Depok',
  });

  assert.equal(plan.decisionCategory, 'AMBIGUOUS');
  assert.equal(plan.travel_pattern, 'PERLU_REVIEW');
  assert.equal(plan.main_mode_category, 'AMBIGU_PERLU_REVIEW');
  assert.equal(plan.mode_classification_confidence, 'LOW');
  assert.equal(plan.main_mode, null);
  assert.ok(plan.reviewReason);
  assert.deepEqual(
    plan.segments.map((s) => s.segmentRole),
    ['UNVERIFIED_ROLE', 'UNVERIFIED_ROLE']
  );
});

test('TC-13: Layanan transportasi umum spesifik dikenali terpisah (LRT Jakarta vs LRT Jabodebek, TransJakarta/BRT, JakLingko, Angkot, Bus Umum, KA Antarkota)', () => {
  const lrtJkt = parseRespondentModePlan({modeOutbound1Raw: 'Motor -> LRT Jakarta'});
  const lrtJb = parseRespondentModePlan({modeOutbound1Raw: 'Motor -> LRT Jabodebek'});
  const brt = parseRespondentModePlan({modeOutbound1Raw: 'Ojek Online -> TransJakarta / BRT'});
  const angkotFeeder = parseRespondentModePlan({modeOutbound1Raw: 'Angkot -> KRL Commuter Line'});
  const bus = parseRespondentModePlan({modeOutbound1Raw: 'Motor -> Bus Umum'});
  const ka = parseRespondentModePlan({modeOutbound1Raw: 'Taksi Online -> Kereta Antarkota'});

  assert.equal(lrtJkt.primaryMainModeId, 'LRT_JAKARTA');
  assert.equal(lrtJb.primaryMainModeId, 'LRT_JABODEBEK');
  assert.notEqual(lrtJkt.segments[1].serviceCategory, lrtJb.segments[1].serviceCategory);

  assert.equal(brt.access_mode, 'Ojek Online (Ojol)');
  assert.equal(brt.main_mode, 'TransJakarta');
  assert.equal(brt.decisionCategory, 'EXPLICIT');

  assert.equal(angkotFeeder.access_mode, 'Angkot / Angkutan Kota');
  assert.equal(angkotFeeder.main_mode, 'KRL Commuter Line');
  assert.equal(angkotFeeder.segments[0].segmentRole, 'ACCESS_FEEDER');
  assert.equal(angkotFeeder.segments[1].segmentRole, 'MAIN_MODE');

  assert.equal(bus.access_mode, 'Sepeda Motor');
  assert.equal(bus.main_mode, 'Bus Umum / Bus Kota');
  assert.equal(ka.access_mode, 'Taksi Online');
  assert.equal(ka.main_mode, 'Kereta Antarkota (KAI)');
});

test('TC-14: Duplicate segmentIndex guard prevents double-counting in carbon emission calculation', async () => {
  const settings = makeSettings();
  const snap = buildTestSnapshot(
    'dedup_seg.xlsx',
    [
      {
        ID_Master: 'DEDUP-SEG-01',
        Lokasi_Asal_Mentah: 'Perumahan Depok Jaya, Pancoran Mas',
        Kecamatan_Teridentifikasi: 'Pancoran Mas',
        Kota_Kabupaten_Teridentifikasi: 'Kota Depok',
        Moda_Utama_Terstandar: 'Transportasi Umum Massal',
        Moda_Detail_Pergi_1: 'Motor -> KRL',
        Moda_Transit_Pergi_2_sd_5: '',
      },
    ],
    settings
  );
  const groups = snap.routeGroups;
  const gateway = new SimulatedLiveProxyGateway({delayMs: 1});
  const mm = await executeMultimodalSequence({
    gateway,
    origin: {
      placeId: 'ChIJ_origin_depok',
      displayName: 'Depok Jaya',
      formattedAddress: 'Depok Jaya, Kota Depok',
      lat: -6.394,
      lng: 106.814,
      precision: 'PLACE_SPECIFIC',
      source: 'GOOGLE_PLACES_API',
      retrievedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 86400000).toISOString(),
    },
    destination: settings.destination,
    modePlan: snap.rows[0].modePlan,
    geoResolution: snap.rows[0].geoResolution,
    departureProfile: settings.departureProfile,
    resultSource: 'GOOGLE_MAPS_LIVE',
  });

  // Deliberately inject a duplicate copy of segment 1 into the segments array to verify exporter deduplication
  const duplicatedSegments = [mm.segments[0], {...mm.segments[0]}, mm.segments[1]];
  snap.results[groups[0].routeFingerprint] = {
    routeGroupId: groups[0].routeGroupId,
    routeFingerprint: groups[0].routeFingerprint,
    status: 'BERHASIL_GOOGLE_MAPS',
    source: 'GOOGLE_MAPS_LIVE',
    resolvedOrigin: null,
    destination: settings.destination,
    totalDistanceMeters: mm.candidate.totalDistanceMeters,
    totalDistanceKm: (mm.candidate.totalDistanceMeters || 0) / 1000,
    transitDistanceMeters: mm.candidate.transitDistanceMeters,
    walkingDistanceMeters: mm.candidate.walkingDistanceMeters,
    durationSecondsInfoOnly: mm.candidate.durationSeconds,
    segments: duplicatedSegments,
    selectionAudit: null,
    calculatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 86400000).toISOString(),
    policyVersion: settings.policy.policyVersion,
    algorithmVersion: 'v3.1.0',
    providerSchemaVersion: 'gmp-routes-v2-places-v1',
    transitRegistryVersion: 'jabodetabek-transit-2026-12-02',
    departureProfileKey: groups[0].departureProfileKey,
    humanReason: 'Valid',
    notes: [],
  };

  const carbon = buildCarbonEmissionFinalWorkbook(snap, {
    approvedEmissionFactors: APPROVED_TEST_FACTORS,
  });
  const wb = XLSX.read(carbon.buffer, {type: 'array'});
  const segRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets['DETAIL_SEGMEN']);
  const respRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets['HASIL_RESPONDEN']);
  assert.equal(segRows.length, 2, 'Duplicate segmentIndex must be deduplicated, never double-counted');

  const kmMotor = Number(segRows[0]['Jarak_Segmen_km']);
  const kmKrl = Number(segRows[1]['Jarak_Segmen_km']);
  const expectedEm = Math.round((kmMotor * 0.084 + kmKrl * 0.028) * 10000) / 10000;
  assert.equal(respRows[0]['Emisi_Per_Perjalanan_kgCO2e'], expectedEm);
});

test('TC-15: Legacy IndexedDB snapshot without normalized_mode_chain or role fields migrates cleanly without TypeError', async () => {
  const settings = makeSettings();
  const snap = buildTestSnapshot(
    'legacy_idb.xlsx',
    [
      {
        ID_Master: 'LEG-001',
        Lokasi_Asal_Mentah: 'Perumahan Depok Jaya, Pancoran Mas',
        Kecamatan_Teridentifikasi: 'Pancoran Mas',
        Kota_Kabupaten_Teridentifikasi: 'Kota Depok',
        Moda_Utama_Terstandar: 'KRL Commuter Line',
        Moda_Detail_Pergi_1: 'Sepeda Motor -> KRL Commuter Line -> TransJakarta',
        Moda_Transit_Pergi_2_sd_5: '',
      },
    ],
    settings
  );

  // Strip all new classification fields to reproduce a pre-upgrade IndexedDB snapshot
  const stripModePlan = (mp: unknown) => {
    const clone = structuredClone(mp) as Record<string, unknown>;
    delete clone.raw_mode_response;
    delete clone.normalized_mode_chain;
    delete clone.access_mode;
    delete clone.main_mode;
    delete clone.transfer_mode;
    delete clone.egress_mode;
    delete clone.main_mode_category;
    delete clone.travel_pattern;
    delete clone.mode_classification_confidence;
    delete clone.classification_reason;
    delete clone.primaryMainModeId;
    delete clone.mainModeIds;
    delete clone.accessModeId;
    delete clone.transferModeIds;
    delete clone.egressModeId;
    if (Array.isArray(clone.segments)) {
      clone.segments = clone.segments.map((s) => {
        const sc = {...(s as Record<string, unknown>)};
        delete sc.segmentRole;
        delete sc.serviceCategory;
        return sc;
      });
    }
    return clone;
  };

  const legacySnap = structuredClone(snap);
  legacySnap.rows[0].modePlan = stripModePlan(legacySnap.rows[0].modePlan) as never;
  legacySnap.routeGroups[0].modePlan = stripModePlan(legacySnap.routeGroups[0].modePlan) as never;

  // 1. Direct resolveRowExportOutput on unmigrated legacy row must NOT throw TypeError
  const directResolved = resolveRowExportOutput({
    row: legacySnap.rows[0],
    group: legacySnap.routeGroups[0],
    result: null,
  });
  assert.equal(
    directResolved.outputFields.Rangkaian_Moda_Normalisasi,
    'Sepeda Motor -> KRL Commuter Line -> TransJakarta'
  );
  assert.equal(directResolved.outputFields.Moda_Pengumpan_Access, 'Sepeda Motor');
  assert.equal(directResolved.outputFields.Moda_Utama_Hasil, 'KRL Commuter Line -> TransJakarta');
  assert.equal(directResolved.outputFields.Kategori_Moda_Utama, 'Angkutan Umum Massal');

  // 2. Repository migration on load upgrades rows & groups automatically
  const migrated = migrateWorkspaceSnapshot(legacySnap);
  assert.deepEqual(migrated.rows[0].modePlan.normalized_mode_chain, [
    'Sepeda Motor',
    'KRL Commuter Line',
    'TransJakarta',
  ]);
  assert.equal(migrated.rows[0].modePlan.main_mode, 'KRL Commuter Line -> TransJakarta');
  assert.equal(migrated.routeGroups[0].modePlan.access_mode, 'Sepeda Motor');

  // 3. All 3 exporters succeed even on the unmigrated legacy snapshot
  const masterOut = buildMasterResultWorkbook(legacySnap);
  assert.ok(masterOut.buffer.byteLength > 0);
  const carbonOut = buildCarbonEmissionFinalWorkbook(legacySnap);
  assert.ok(carbonOut.buffer.byteLength > 0);
  const portableOut = exportPortableCheckpointWorkbook(legacySnap);
  assert.ok(portableOut.buffer.byteLength > 0);
});

