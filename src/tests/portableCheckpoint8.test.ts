import test from 'node:test';
import assert from 'node:assert/strict';
import * as XLSX from 'xlsx';
import {
  ALGORITHM_VERSION,
  CACHE_SCHEMA_VERSION,
  DEFAULT_CACHE_TTL_DAYS,
  POLICY_VERSION,
  PORTABLE_CHECKPOINT_FORMAT_VERSION,
  PROVIDER_SCHEMA_VERSION,
  TRANSIT_REGISTRY_VERSION,
  type CanonicalPlace,
  type PersistedWorkspaceSnapshot,
  type RouteCandidateInput,
  type RouteGroupResult,
} from '../domain/types';
import {BatchJobRunner, initializeJobsForGroups} from '../automation/jobScheduler';
import {
  buildCarbonEmissionFinalWorkbook,
  CARBON_FINAL_SHEETS,
} from '../exporters/carbonEmissionExporter';
import {parseMasterWorkbookBuffer} from '../importers/masterImporter';
import {
  applyPortableCheckpointImport,
  computePackageChecksum,
  computePortableStatusSummary,
  computeRoutingInputHash,
  computeSourceRowHash,
  exportPortableCheckpointWorkbook,
  PORTABLE_REQUIRED_SHEETS,
  previewPortableCheckpointImport,
} from '../portable/portableCheckpointService';
import {
  computeCacheExpiryIso,
  DEFAULT_TRISAKTI_DESTINATION,
  type RouteProviderGateway,
} from '../provider/googleMapsGateway';
import {buildRouteGroupsFromRows} from '../routing/routeGrouping';
import {buildDepartureProfileKey} from '../routing/routePolicy';
import {
  createEmptyWorkspaceSnapshot,
  InMemoryWorkspaceRepository,
} from '../storage/indexedDbRepository';

/**
 * Helper: builds a deterministic 100-respondent workspace matching Section L TEST 1 exactly:
 * - R-001..R-060: COMPLETED_VALID (60 unique routes with valid distances)
 * - R-061..R-080: NOT_CALCULATED (20)
 * - R-081..R-090: FAILED_RETRYABLE (10)
 * - R-091..R-095: NEEDS_REVIEW (5 — generic "Rumah" / ambiguous "Kendaraan Pribadi")
 * - R-096..R-100: SIMULATION_ONLY (5 — DRY_RUN_MOCK)
 */
function build100RespondentTestWorkspace(): PersistedWorkspaceSnapshot {
  const headers = [
    'ID_Master',
    'Alamat_Asal',
    'Kecamatan',
    'Kota_Kabupaten',
    'Moda_Pergi_1',
    'Frekuensi_Mingguan',
    'Fakultas',
  ];
  const aoa: Array<Array<string | number>> = [headers];

  for (let i = 1; i <= 100; i++) {
    const id = `R-${String(i).padStart(3, '0')}`;
    if (i >= 91 && i <= 95) {
      // 5 NEEDS_REVIEW (generic placeholder / ambiguous mode)
      aoa.push([
        id,
        i % 2 === 0 ? 'Rumah' : 'Jl. Kebon Jeruk No. ' + i,
        i % 2 === 0 ? '' : 'Kebon Jeruk',
        i % 2 === 0 ? '' : 'Jakarta Barat',
        i % 2 === 0 ? 'Sepeda Motor' : 'Kendaraan Pribadi',
        5,
        'FTI',
      ]);
    } else {
      // 95 clear, unique origin + explicit mode routes
      aoa.push([
        id,
        `Jl. Penelitian Trisakti No. ${i}, Kemanggisan`,
        'Palmerah',
        'Jakarta Barat',
        i % 2 === 0 ? 'Sepeda Motor' : 'Mobil Pribadi',
        5,
        'FTSP',
      ]);
    }
  }

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  XLSX.utils.book_append_sheet(wb, ws, 'MASTER');
  const buf = new Uint8Array(XLSX.write(wb, {type: 'array', bookType: 'xlsx'}) as ArrayBuffer);

  const parsed = parseMasterWorkbookBuffer(buf, {
    fileName: 'Survei_100_Responden.xlsx',
    fileSizeBytes: buf.byteLength,
  });

  const base = createEmptyWorkspaceSnapshot();
  const grouped = buildRouteGroupsFromRows({
    rows: parsed.rows,
    destination: base.settings.destination,
    departureProfile: base.settings.departureProfile,
    policy: base.settings.policy,
  });

  const nowIso = new Date().toISOString();
  const expiresAt = computeCacheExpiryIso(nowIso, DEFAULT_CACHE_TTL_DAYS);
  const depKey = buildDepartureProfileKey(base.settings.departureProfile);

  const results: Record<string, RouteGroupResult> = {};
  const jobs = initializeJobsForGroups({
    datasetFingerprint: parsed.metadata.datasetFingerprint,
    routeGroups: grouped.routeGroups,
    existingJobs: {},
    results: {},
    destination: base.settings.destination,
  });

  for (const row of grouped.rows) {
    const num = Number(row.respondentId.replace('R-', ''));
    if (num >= 1 && num <= 60) {
      // 60 COMPLETED_VALID
      const distMeters = 5000 + num * 120;
      results[row.routeFingerprint] = {
        routeGroupId: row.routeGroupId,
        routeFingerprint: row.routeFingerprint,
        status: 'BERHASIL_GOOGLE_MAPS',
        source: 'GOOGLE_MAPS_LIVE',
        cacheLayerHit: 'LAYER_4_GOOGLE_MAPS_LIVE',
        resolvedOrigin: {
          placeId: `pid_${row.respondentId}`,
          displayName: row.originRaw,
          formattedAddress: `${row.originRaw}, Palmerah, Jakarta Barat`,
          lat: -6.185 - num * 0.0002,
          lng: 106.78 + num * 0.0002,
          precision: 'EXACT_ADDRESS',
          source: 'GOOGLE_PLACES_API',
          retrievedAt: nowIso,
          expiresAt,
        },
        destination: base.settings.destination,
        totalDistanceMeters: distMeters,
        totalDistanceKm: Math.round((distMeters / 1000) * 100) / 100,
        transitDistanceMeters: 0,
        walkingDistanceMeters: 0,
        durationSecondsInfoOnly: 900,
        segments: [
          {
            segmentIndex: 1,
            rawModeText: row.modeOutbound1Raw,
            canonicalModeId: row.modePlan.segments[0]?.canonicalModeId || 'SEPEDA_MOTOR',
            serviceId: null,
            serviceNameObserved: row.modePlan.segments[0]?.canonicalLabel || 'Sepeda Motor',
            agencyNameObserved: null,
            lineNameObserved: null,
            originLabel: row.originRaw,
            destinationLabel: base.settings.destination.formattedAddress,
            distanceMeters: distMeters,
            walkingAccessMeters: 0,
            transitDistanceMeters: 0,
            durationSeconds: 900,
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
        calculatedAt: nowIso,
        expiresAt,
        policyVersion: POLICY_VERSION,
        algorithmVersion: ALGORITHM_VERSION,
        providerSchemaVersion: PROVIDER_SCHEMA_VERSION,
        cacheSchemaVersion: CACHE_SCHEMA_VERSION,
        transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
        departureProfileKey: depKey,
        humanReason: 'Dihitung valid pada Akun AI Studio A.',
        notes: [],
      };
      jobs[row.routeGroupId].status = 'COMPLETED';
      jobs[row.routeGroupId].checkpointStage = 'COMPLETED';
    } else if (num >= 61 && num <= 80) {
      // 20 NOT_CALCULATED
      jobs[row.routeGroupId].status = 'READY';
    } else if (num >= 81 && num <= 90) {
      // 10 FAILED_RETRYABLE
      jobs[row.routeGroupId].status = 'FAILED_RETRYABLE';
      jobs[row.routeGroupId].lastErrorCategory = 'QUOTA_EXCEEDED';
      jobs[row.routeGroupId].lastErrorMessage = 'Kuota harian akun A habis sementara.';
    } else if (num >= 91 && num <= 95) {
      // 5 NEEDS_REVIEW (already marked NEEDS_REVIEW / SKIPPED by eligibility)
      jobs[row.routeGroupId].status = 'NEEDS_REVIEW';
    } else if (num >= 96 && num <= 100) {
      // 5 SIMULATION_ONLY
      results[row.routeFingerprint] = {
        routeGroupId: row.routeGroupId,
        routeFingerprint: row.routeFingerprint,
        status: 'SIMULASI_BUKAN_HASIL_VALID',
        source: 'DRY_RUN_MOCK',
        cacheLayerHit: 'DRY_RUN_SIMULATION',
        resolvedOrigin: null,
        destination: base.settings.destination,
        totalDistanceMeters: null,
        totalDistanceKm: null,
        simulatedPreviewMeters: 8400,
        transitDistanceMeters: null,
        walkingDistanceMeters: null,
        durationSecondsInfoOnly: null,
        segments: [],
        selectionAudit: null,
        calculatedAt: nowIso,
        expiresAt: null,
        policyVersion: POLICY_VERSION,
        algorithmVersion: ALGORITHM_VERSION,
        providerSchemaVersion: PROVIDER_SCHEMA_VERSION,
        cacheSchemaVersion: CACHE_SCHEMA_VERSION,
        transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
        departureProfileKey: depKey,
        humanReason: 'Simulasi Dry-Run (bukan hasil valid).',
        notes: [],
      };
      jobs[row.routeGroupId].status = 'READY';
    }
  }

  return {
    ...base,
    metadata: parsed.metadata,
    rows: grouped.rows,
    routeGroups: grouped.routeGroups,
    jobs,
    results,
    portableState: {
      datasetId: 'DS_TRISAKTI_100',
      lastExportedAt: null,
      lastImportedAt: null,
      lastImportedFileName: null,
      exportLicensePolicy: 'TEMPORARY_CHECKPOINT_30D',
      respondentMeta: {},
      preMergeBackupCount: 0,
    },
  };
}

/**
 * Instrumented LIVE spy gateway (zero real network calls!) that records every origin/route
 * request so TEST 2 & TEST 7 can PROVE zero requests are sent for COMPLETED_VALID!
 */
class CountingLiveSpyGateway implements RouteProviderGateway {
  public readonly mode = 'SERVER_PROXY' as const;
  public readonly placeQueries: string[] = [];
  public readonly routeCalls: Array<{originName: string; travelMode: string}> = [];
  private readonly maxCallsToComplete: number | null;
  private completedRouteCalls = 0;

  constructor(options: {maxCallsToComplete?: number} = {}) {
    this.maxCallsToComplete = options.maxCallsToComplete ?? null;
  }

  async healthCheck() {
    return {
      mode: 'SERVER_PROXY' as const,
      proxyConfigured: true,
      liveVerified: true,
      placesApiState: 'OK' as const,
      routesApiState: 'OK' as const,
      projectLabel: 'Spy Project',
      message: 'Spy gateway OK',
      checkedAt: new Date().toISOString(),
    };
  }

  async resolvePlace(params: {query: string; expectedPrecision: CanonicalPlace['precision']}) {
    this.placeQueries.push(params.query);
    const nowIso = new Date().toISOString();
    return {
      place: {
        placeId: `spy_pid_${this.placeQueries.length}`,
        displayName: params.query,
        formattedAddress: params.query,
        lat: -6.192,
        lng: 106.775,
        precision: params.expectedPrecision,
        source: 'GOOGLE_PLACES_API' as const,
        retrievedAt: nowIso,
        expiresAt: computeCacheExpiryIso(nowIso, DEFAULT_CACHE_TTL_DAYS),
      },
      physicalRequests: 1,
    };
  }

  async computeRoutes(params: {
    origin: CanonicalPlace;
    destination: CanonicalPlace;
    travelMode: RouteCandidateInput['providerTravelMode'];
  }) {
    if (this.maxCallsToComplete !== null && this.completedRouteCalls >= this.maxCallsToComplete) {
      throw new Error('Quota exhausted midway in Account B');
    }
    this.completedRouteCalls++;
    this.routeCalls.push({originName: params.origin.displayName, travelMode: params.travelMode});
    const dist = 6400 + this.completedRouteCalls * 50;
    return {
      candidates: [
        {
          candidateId: `spy_cand_${this.completedRouteCalls}`,
          providerTravelMode: params.travelMode,
          totalDistanceMeters: dist,
          transitDistanceMeters: 0,
          walkingDistanceMeters: 0,
          durationSeconds: 1100,
          transferCount: 0,
          observedSteps: [{travelMode: params.travelMode, distanceMeters: dist}],
        },
      ],
      physicalRequests: 1,
      billableElements: 1,
    };
  }

  async computeMatrix() {
    return {elements: [], physicalRequests: 0, billableElements: 0};
  }
}

test('TEST 1 — PARTIAL EXPORT/IMPORT (100 respondents: 60 valid, 20 not calc, 10 retryable, 5 review, 5 sim)', () => {
  const envA = build100RespondentTestWorkspace();
  const sumA = computePortableStatusSummary(envA);

  assert.equal(sumA.totalRespondents, 100);
  assert.equal(sumA.completedValid, 60);
  assert.equal(sumA.notCalculated, 20);
  assert.equal(sumA.failedRetryable, 10);
  assert.equal(sumA.needsReview, 5);
  assert.equal(sumA.simulationOnly, 5);

  // Export from Account A
  const exported = exportPortableCheckpointWorkbook(envA);
  assert.match(exported.fileName, /^TRISAKTI_ROUTE_LAB_PAKET_LANJUTAN_DS_TRISAKTI_100_\d{8}_\d{6}\.xlsx$/);
  for (const sheet of PORTABLE_REQUIRED_SHEETS) {
    assert.ok(exported.workbook.SheetNames.includes(sheet), `Missing sheet ${sheet}`);
  }

  // Import into completely empty Account B (NO Cloud SQL, NO re-upload of original master!)
  const emptyEnvB = createEmptyWorkspaceSnapshot();
  const previewB = previewPortableCheckpointImport({
    buffer: exported.buffer,
    fileName: exported.fileName,
    activeSnapshot: emptyEnvB,
  });

  assert.equal(previewB.valid, true);
  assert.equal(previewB.checksumVerified, true);
  assert.equal(previewB.totalRespondents, 100);
  assert.equal(previewB.completedValidSkipped, 60);
  assert.equal(previewB.notCalculatedQueued, 20);
  assert.equal(previewB.failedRetryableQueued, 10);
  assert.equal(previewB.needsReviewHeld, 5);
  assert.equal(previewB.simulationRecalcQueued, 5);
  assert.equal(previewB.totalAutoQueuedRespondents, 35);
  assert.equal(previewB.conflicts.length, 0);

  const appliedB = applyPortableCheckpointImport({
    preview: previewB,
    activeSnapshot: emptyEnvB,
  });

  assert.equal(appliedB.snapshot.rows.length, 100);
  const uniqueIds = new Set(appliedB.snapshot.rows.map((r) => r.respondentId));
  assert.equal(uniqueIds.size, 100, 'Zero duplicate respondents');

  const sumB = computePortableStatusSummary(appliedB.snapshot);
  assert.equal(sumB.completedValid, 60, '60 valid results preserved');
  assert.equal(sumB.autoQueueRespondents, 35, '20 not_calc + 10 retryable + 5 sim = 35 queued');
  assert.equal(sumB.needsReview, 5, '5 needs_review held');

  // Verify SIMULATION_ONLY rows do NOT carry fake mock distance as official distance
  const r96 = appliedB.snapshot.rows.find((r) => r.respondentId === 'R-096')!;
  assert.equal(appliedB.snapshot.results[r96.routeFingerprint], undefined);
});

test('TEST 2 — SECOND EXPORT/IMPORT (Account A -> Account B partial work -> Account C / A merge without losing or duplicating)', async () => {
  const envA = build100RespondentTestWorkspace();
  const pkg1 = exportPortableCheckpointWorkbook(envA);

  // Import into Account B
  const emptyEnvB = createEmptyWorkspaceSnapshot();
  const prevB = previewPortableCheckpointImport({
    buffer: pkg1.buffer,
    fileName: pkg1.fileName,
    activeSnapshot: emptyEnvB,
  });
  const envB = applyPortableCheckpointImport({preview: prevB, activeSnapshot: emptyEnvB}).snapshot;

  // Continue partial work in Account B: compute 15 of the 35 queued items, then pause/fail rest
  const spyB = new CountingLiveSpyGateway({maxCallsToComplete: 15});
  const runnerB = new BatchJobRunner({resultSourceMode: 'GOOGLE_MAPS_LIVE', maxRetries: 0, baseBackoffMs: 1});
  const repoB = new InMemoryWorkspaceRepository();
  const afterWorkB = await runnerB.run({
    snapshot: envB,
    gateway: spyB,
    repository: repoB,
  });

  const sumAfterB = computePortableStatusSummary(afterWorkB);
  assert.equal(sumAfterB.completedValid, 75, '60 original + 15 new completed in Account B = 75');

  // Re-export Paket Lanjutan #2 from Account B
  const pkg2 = exportPortableCheckpointWorkbook(afterWorkB);

  // Import Paket Lanjutan #2 back into Account A (which only had 60 valid!)
  const prevMergeA = previewPortableCheckpointImport({
    buffer: pkg2.buffer,
    fileName: pkg2.fileName,
    activeSnapshot: envA,
  });
  assert.equal(prevMergeA.isSameDatasetAsActive, true);
  assert.equal(prevMergeA.conflicts.length, 0);
  assert.equal(prevMergeA.completedValidSkipped, 75);

  const mergedA = applyPortableCheckpointImport({
    preview: prevMergeA,
    activeSnapshot: envA,
  });

  assert.equal(mergedA.snapshot.rows.length, 100);
  const finalSumA = computePortableStatusSummary(mergedA.snapshot);
  assert.equal(finalSumA.completedValid, 75, 'All 60 old + 15 new valid results merged cleanly');
  assert.ok(mergedA.preMergeBackupJson.includes('Pre-merge backup'), 'Backup saved before merge');

  // Also test importing Paket Lanjutan #2 into a brand-new Account C
  const emptyEnvC = createEmptyWorkspaceSnapshot();
  const prevC = previewPortableCheckpointImport({
    buffer: pkg2.buffer,
    fileName: pkg2.fileName,
    activeSnapshot: emptyEnvC,
  });
  const envC = applyPortableCheckpointImport({preview: prevC, activeSnapshot: emptyEnvC}).snapshot;
  assert.equal(computePortableStatusSummary(envC).completedValid, 75);
});

test('TEST 3 — DATA BERUBAH: routing field change marks ONLY that respondent NEEDS_RECALCULATION; non-routing change keeps COMPLETED_VALID', () => {
  const envA = build100RespondentTestWorkspace();
  const pkg = exportPortableCheckpointWorkbook(envA);

  // Edit workbook legitimately (updating hashes + checksum as an upstream master edit would):
  // - R-005: change alamat_asal_mentah (routing field changed!) & clear result_valid -> must become NEEDS_RECALCULATION
  // - R-006: change Fakultas (non-routing column!) -> must STAY COMPLETED_VALID!
  const wb = XLSX.read(pkg.buffer, {type: 'array'});
  const masterRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets['MASTER_RESPONDEN'], {defval: ''});
  const statusRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets['STATUS_PERHITUNGAN'], {defval: ''});
  const petunjukRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets['PETUNJUK'], {defval: ''});

  const destPlaceId = envA.settings.destination.placeId;
  for (const mr of masterRows) {
    if (mr['respondent_id'] === 'R-005') {
      mr['alamat_asal_mentah'] = 'Jl. Baru Berubah Total No. 999, Kebayoran Baru';
      mr['kecamatan_mentah'] = 'Kebayoran Baru';
      mr['kota_kabupaten_mentah'] = 'Jakarta Selatan';
      mr['routing_input_hash'] = computeRoutingInputHash({
        originRaw: String(mr['alamat_asal_mentah']),
        subdistrictRaw: String(mr['kecamatan_mentah']),
        cityRegencyRaw: String(mr['kota_kabupaten_mentah']),
        modePrimaryRaw: String(mr['moda_mentah']),
        modeOutbound1Raw: String(mr['moda_pergi_detail_1']),
        modeOutboundTransitRaw: String(mr['moda_transit_pergi']),
        modeOutboundExtraColumns: [],
        destinationPlaceId: destPlaceId,
      });
      mr['source_row_hash'] = computeSourceRowHash({changed: 'R-005-routing'});
    }
    if (mr['respondent_id'] === 'R-006') {
      mr['Fakultas'] = 'FEB_UPDATED_NON_ROUTING';
      mr['source_row_hash'] = computeSourceRowHash({changed: 'R-006-non-routing'});
      // routing_input_hash remains IDENTICAL!
    }
  }
  for (const sr of statusRows) {
    if (sr['respondent_id'] === 'R-005') {
      sr['calculation_status'] = 'NOT_CALCULATED';
      sr['result_valid'] = 'FALSE';
      sr['jarak_satu_arah_km'] = '';
    }
  }

  const newChecksum = computePackageChecksum({
    datasetId: 'DS_TRISAKTI_100',
    formatVersion: PORTABLE_CHECKPOINT_FORMAT_VERSION,
    masterRows: masterRows.map((m) => ({
      respondent_id: String(m['respondent_id']),
      source_row_hash: String(m['source_row_hash']),
      routing_input_hash: String(m['routing_input_hash']),
    })),
    statusRows: statusRows.map((s) => ({
      respondent_id: String(s['respondent_id']),
      calculation_status: String(s['calculation_status']),
      result_valid: String(s['result_valid']),
      jarak_satu_arah_km: s['jarak_satu_arah_km'] === '' ? '' : Number(s['jarak_satu_arah_km']),
      result_version: Number(s['result_version']) || 1,
    })),
  });
  for (const pr of petunjukRows) {
    if (pr['Parameter'] === 'Package_Checksum') pr['Nilai'] = newChecksum;
  }

  wb.Sheets['MASTER_RESPONDEN'] = XLSX.utils.json_to_sheet(masterRows);
  wb.Sheets['STATUS_PERHITUNGAN'] = XLSX.utils.json_to_sheet(statusRows);
  wb.Sheets['PETUNJUK'] = XLSX.utils.json_to_sheet(petunjukRows);
  const editedBuf = new Uint8Array(XLSX.write(wb, {type: 'array', bookType: 'xlsx'}) as ArrayBuffer);

  const preview = previewPortableCheckpointImport({
    buffer: editedBuf,
    fileName: 'Edited_R005_R006.xlsx',
    activeSnapshot: envA,
  });

  assert.equal(preview.needsRecalculationQueued, 1, 'ONLY R-005 needs recalculation');
  assert.equal(preview.nonRoutingFieldChangesPreserved, 1, 'R-006 non-routing edit preserved');
  assert.equal(preview.completedValidSkipped, 59, 'Other 59 valid respondents remain COMPLETED_VALID');

  const applied = applyPortableCheckpointImport({preview, activeSnapshot: envA});
  assert.equal(
    applied.snapshot.portableState?.respondentMeta['R-005']?.forcedStatus,
    'NEEDS_RECALCULATION'
  );
  const r006 = applied.snapshot.rows.find((r) => r.respondentId === 'R-006')!;
  assert.ok(applied.snapshot.results[r006.routeFingerprint]?.totalDistanceMeters! > 0);
});

test('TEST 4 — FILE RUSAK: missing sheet, unknown format_version, and bad checksum rejected without altering active dataset', () => {
  const envA = build100RespondentTestWorkspace();
  const beforeRowCount = envA.rows.length;
  const beforeResultCount = Object.keys(envA.results).length;
  const pkg = exportPortableCheckpointWorkbook(envA);

  // 4A. Missing required sheet
  const wbMissing = XLSX.read(pkg.buffer, {type: 'array'});
  wbMissing.SheetNames = wbMissing.SheetNames.filter((s) => s !== 'STATUS_PERHITUNGAN');
  delete wbMissing.Sheets['STATUS_PERHITUNGAN'];
  const bufMissing = new Uint8Array(XLSX.write(wbMissing, {type: 'array', bookType: 'xlsx'}) as ArrayBuffer);

  assert.throws(
    () =>
      previewPortableCheckpointImport({
        buffer: bufMissing,
        fileName: 'Corrupt_MissingSheet.xlsx',
        activeSnapshot: envA,
      }),
    /sheet wajib tidak ditemukan/i
  );

  // 4B. Unknown format_version
  const wbVer = XLSX.read(pkg.buffer, {type: 'array'});
  const pRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wbVer.Sheets['PETUNJUK'], {defval: ''});
  for (const r of pRows) {
    if (r['Parameter'] === 'Format_Version') r['Nilai'] = 'unknown-v999';
  }
  wbVer.Sheets['PETUNJUK'] = XLSX.utils.json_to_sheet(pRows);
  const bufVer = new Uint8Array(XLSX.write(wbVer, {type: 'array', bookType: 'xlsx'}) as ArrayBuffer);

  assert.throws(
    () =>
      previewPortableCheckpointImport({
        buffer: bufVer,
        fileName: 'Corrupt_Version.xlsx',
        activeSnapshot: envA,
      }),
    /Versi format Paket Lanjutan tidak dikenal/i
  );

  // 4C. Tampered distance without matching checksum
  const wbTamper = XLSX.read(pkg.buffer, {type: 'array'});
  const sRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wbTamper.Sheets['STATUS_PERHITUNGAN'], {defval: ''});
  sRows[0]['jarak_satu_arah_km'] = 999.99;
  wbTamper.Sheets['STATUS_PERHITUNGAN'] = XLSX.utils.json_to_sheet(sRows);
  const bufTamper = new Uint8Array(XLSX.write(wbTamper, {type: 'array', bookType: 'xlsx'}) as ArrayBuffer);

  assert.throws(
    () =>
      previewPortableCheckpointImport({
        buffer: bufTamper,
        fileName: 'Corrupt_Checksum.xlsx',
        activeSnapshot: envA,
      }),
    /Checksum Paket Lanjutan tidak cocok/i
  );

  // Active dataset remains completely intact
  assert.equal(envA.rows.length, beforeRowCount);
  assert.equal(Object.keys(envA.results).length, beforeResultCount);
});

test('TEST 5 — KONFLIK: differing valid distances for same respondent_id surface conflict and NEVER overwrite silently', () => {
  const envA = build100RespondentTestWorkspace();
  const envModified = structuredClone(envA);

  // Change valid distance for R-001 in envModified (different valid result for same routing input!)
  const r001 = envModified.rows.find((r) => r.respondentId === 'R-001')!;
  const origKm = envA.results[r001.routeFingerprint].totalDistanceKm!;
  const altKm = Number((origKm + 4.25).toFixed(2));
  envModified.results[r001.routeFingerprint].totalDistanceMeters = Math.round(altKm * 1000);
  envModified.results[r001.routeFingerprint].totalDistanceKm = altKm;

  const pkgConflict = exportPortableCheckpointWorkbook(envModified);
  const preview = previewPortableCheckpointImport({
    buffer: pkgConflict.buffer,
    fileName: 'Conflict_R001.xlsx',
    activeSnapshot: envA,
  });

  assert.equal(preview.conflicts.length, 1);
  assert.equal(preview.conflicts[0].respondentId, 'R-001');
  assert.equal(preview.conflicts[0].existingDistanceKm, origKm);
  assert.equal(preview.conflicts[0].importedDistanceKm, altKm);

  // Applying WITHOUT explicit conflict resolution MUST throw (never silent overwrite!)
  assert.throws(
    () => applyPortableCheckpointImport({preview, activeSnapshot: envA}),
    /Konflik belum diselesaikan/i
  );

  // Choosing KEEP_EXISTING preserves original distance
  const kept = applyPortableCheckpointImport({
    preview,
    activeSnapshot: envA,
    options: {conflictResolutions: {'R-001': 'KEEP_EXISTING'}},
  });
  const keptRow = kept.snapshot.rows.find((r) => r.respondentId === 'R-001')!;
  assert.equal(kept.snapshot.results[keptRow.routeFingerprint].totalDistanceKm, origKm);

  // Choosing USE_IMPORTED applies imported distance
  const used = applyPortableCheckpointImport({
    preview,
    activeSnapshot: envA,
    options: {conflictResolutions: {'R-001': 'USE_IMPORTED'}},
  });
  const usedRow = used.snapshot.rows.find((r) => r.respondentId === 'R-001')!;
  assert.equal(used.snapshot.results[usedRow.routeFingerprint].totalDistanceKm, altKm);
});

test('TEST 6 — API KEY TIDAK IKUT: exported Paket Lanjutan contains ZERO API keys, tokens, or secrets across all sheets', () => {
  const envA = build100RespondentTestWorkspace();
  // Inject a fake API key pattern into an error message to verify scrubbing!
  const job81 = Object.values(envA.jobs).find((j) => j.status === 'FAILED_RETRYABLE')!;
  job81.lastErrorMessage = `Request failed with key ${'AIza' + 'SyFAKEKEY1234567890ABCDEFGHIJKLM'} and Bearer secret_tok_999`;

  const pkg = exportPortableCheckpointWorkbook(envA);
  const wb = XLSX.read(pkg.buffer, {type: 'array'});
  for (const sheetName of wb.SheetNames) {
    const csv = XLSX.utils.sheet_to_csv(wb.Sheets[sheetName]);
    assert.equal(/AIza[0-9A-Za-z_-]{10,}/.test(csv), false, `Found raw API key in ${sheetName}`);
    assert.equal(/secret_tok_999/.test(csv), false, `Found Bearer token in ${sheetName}`);
    assert.equal(/GOOGLE_MAPS_API_KEY_SLOT/.test(csv), false, `Found env secret var in ${sheetName}`);
  }
});

test('TEST 7 — PENGHEMATAN API: after import, ZERO routing/places requests sent for 60 COMPLETED_VALID or 5 NEEDS_REVIEW', async () => {
  const envA = build100RespondentTestWorkspace();
  const pkg = exportPortableCheckpointWorkbook(envA);

  const emptyEnvB = createEmptyWorkspaceSnapshot();
  const preview = previewPortableCheckpointImport({
    buffer: pkg.buffer,
    fileName: pkg.fileName,
    activeSnapshot: emptyEnvB,
  });
  const envB = applyPortableCheckpointImport({preview, activeSnapshot: emptyEnvB}).snapshot;

  const spy = new CountingLiveSpyGateway();
  const runner = new BatchJobRunner({
    resultSourceMode: 'GOOGLE_MAPS_LIVE',
    maxRetries: 0,
    baseBackoffMs: 1,
  });
  const repo = new InMemoryWorkspaceRepository();

  const finalSnap = await runner.run({
    snapshot: envB,
    gateway: spy,
    repository: repo,
  });

  // EXACTLY 35 eligible non-valid respondents (20 NOT_CALCULATED + 10 FAILED_RETRYABLE + 5 SIMULATION_ONLY)
  assert.equal(
    spy.routeCalls.length,
    35,
    `Expected exactly 35 route requests (0 for 60 COMPLETED_VALID & 0 for 5 NEEDS_REVIEW), got ${spy.routeCalls.length}`
  );
  assert.equal(spy.placeQueries.length, 35);

  // Confirm ZERO requests were sent for any R-001..R-060 origin!
  for (let i = 1; i <= 60; i++) {
    const marker = `No. ${i},`;
    const calledForCompleted = spy.placeQueries.some((q) => q.includes(marker));
    assert.equal(calledForCompleted, false, `Should NEVER call API for already COMPLETED_VALID R-${i}`);
  }

  const finalSum = computePortableStatusSummary(finalSnap);
  assert.equal(finalSum.completedValid, 95, '60 original + 35 newly calculated = 95 valid');
  assert.equal(finalSum.needsReview, 5, '5 needs review remain held');
});

test('TEST 8 — EXCEL FINAL (HASIL EMISI KARBON): exact 4 clean sheets, zero duplicates, zero synthetic values, uncited factor not calculated', () => {
  const envA = build100RespondentTestWorkspace();

  // Case A: Default (no approved emission factors) -> emissions MUST be blank & FAKTOR_BELUM_DITETAPKAN
  const finalNoFactor = buildCarbonEmissionFinalWorkbook(envA);
  const sheetNames: string[] = [...finalNoFactor.workbook.SheetNames];
  assert.equal(sheetNames.includes('LOG_API'), false);
  assert.equal(sheetNames.includes('AUDIT_REVIEW_86'), false);
  assert.deepEqual(sheetNames, [...CARBON_FINAL_SHEETS]);
  assert.equal(finalNoFactor.summary.totalRespondents, 100);
  assert.equal(finalNoFactor.summary.validRespondents, 60);
  assert.equal(finalNoFactor.summary.emissionFactorStatus, 'FAKTOR_BELUM_DITETAPKAN');

  const respRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    finalNoFactor.workbook.Sheets['HASIL_RESPONDEN'],
    {defval: ''}
  );
  assert.equal(respRows.length, 100, 'All 100 respondents present with zero duplicates');

  const r001 = respRows.find((r) => r['ID_Responden_Anonim'] === 'R-001')!;
  assert.ok(typeof r001['Jarak_Satu_Arah_km'] === 'number' && r001['Jarak_Satu_Arah_km'] > 0);
  assert.equal(r001['Emisi_Per_Perjalanan_kgCO2e'], '', 'Emission blank when no approved factor');
  assert.equal(r001['Status_Kualitas_Data'], 'FAKTOR_BELUM_DITETAPKAN');

  // R-096 (SIMULATION_ONLY) must have blank distance & blank emission (no synthetic numbers!)
  const r096 = respRows.find((r) => r['ID_Responden_Anonim'] === 'R-096')!;
  assert.equal(r096['Jarak_Satu_Arah_km'], '', 'Simulation distance MUST NOT appear in final Excel');
  assert.equal(r096['Emisi_Per_Perjalanan_kgCO2e'], '');

  // Case B: Supply 1 cited factor (SEPEDA_MOTOR) & 1 uncited factor (MOBIL_PRIBADI without sourceCitation)
  const finalPartialFactor = buildCarbonEmissionFinalWorkbook(envA, {
    approvedEmissionFactors: {
      SEPEDA_MOTOR: {
        canonicalModeId: 'SEPEDA_MOTOR',
        modeName: 'Sepeda Motor',
        factorKgCo2ePerPkm: 0.072,
        unit: 'kgCO2e/pkm',
        sourceCitation: 'KLHK / IPCC 2006 Mobile Combustion (Contoh Resmi Peneliti)',
        publicationYear: '2024',
        approvedBy: 'Tim Peneliti Trisakti',
      },
      MOBIL_PRIBADI: {
        canonicalModeId: 'MOBIL_PRIBADI',
        modeName: 'Mobil Pribadi',
        factorKgCo2ePerPkm: 0.19,
        unit: 'kgCO2e/pkm',
        sourceCitation: '', // EMPTY SOURCE -> MUST BE REJECTED!
        publicationYear: '',
        approvedBy: '',
      },
    },
  });

  const respRowsB = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    finalPartialFactor.workbook.Sheets['HASIL_RESPONDEN'],
    {defval: ''}
  );
  // Even-numbered R-002 is Sepeda Motor (cited factor -> calculated!)
  const r002 = respRowsB.find((r) => r['ID_Responden_Anonim'] === 'R-002')!;
  assert.ok(typeof r002['Emisi_Per_Perjalanan_kgCO2e'] === 'number' && r002['Emisi_Per_Perjalanan_kgCO2e'] > 0);
  assert.equal(r002['Status_Kualitas_Data'], 'VALID');

  // Odd-numbered R-001 is Mobil Pribadi (uncited factor -> MUST NOT be calculated!)
  const r001B = respRowsB.find((r) => r['ID_Responden_Anonim'] === 'R-001')!;
  assert.equal(r001B['Emisi_Per_Perjalanan_kgCO2e'], '', 'Uncited factor MUST NOT compute emission');
  assert.equal(r001B['Status_Kualitas_Data'], 'FAKTOR_BELUM_DITETAPKAN');

  // Confirm ZERO internal transfer/debug/secret tokens anywhere in final Excel
  for (const sName of finalPartialFactor.workbook.SheetNames) {
    const csv = XLSX.utils.sheet_to_csv(finalPartialFactor.workbook.Sheets[sName]);
    assert.equal(/AIza[0-9A-Za-z_-]{10,}/.test(csv), false);
    assert.equal(/routeFingerprint|source_row_hash|Package_Checksum/.test(csv), false);
  }
});

test('BONUS TEST 9 — Provider License Strict Policy marks Google Maps distances as PROVIDER_RESULT_NOT_EXPORTABLE', () => {
  const envA = build100RespondentTestWorkspace();
  const strictPkg = exportPortableCheckpointWorkbook(envA, {
    exportLicensePolicy: 'STRICT_NO_PROVIDER_DISTANCE_EXPORT',
  });

  assert.equal(strictPkg.summary.notExportable, 60);
  assert.equal(strictPkg.summary.completedValid, 0);

  const statusRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(
    strictPkg.workbook.Sheets['STATUS_PERHITUNGAN'],
    {defval: ''}
  );
  const r001 = statusRows.find((r) => r['respondent_id'] === 'R-001')!;
  assert.equal(r001['calculation_status'], 'PROVIDER_RESULT_NOT_EXPORTABLE');
  assert.equal(r001['jarak_satu_arah_km'], '', 'Strict mode blanks Google Maps distance honestly');
  assert.equal(r001['result_valid'], 'FALSE');

  // Ensure destination constant is intact
  assert.ok(DEFAULT_TRISAKTI_DESTINATION.placeId.length > 0);
});
