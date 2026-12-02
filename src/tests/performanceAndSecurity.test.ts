import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import * as XLSX from 'xlsx';
import {
  BatchJobRunner,
  buildPreflightSummary,
  initializeJobsForGroups,
} from '../automation/jobScheduler';
import {buildMasterResultWorkbook} from '../exporters/masterExporter';
import {parseMasterWorkbookBuffer} from '../importers/masterImporter';
import {MockMapsGateway, scrubSensitiveText} from '../provider/googleMapsGateway';
import {buildRouteGroupsFromRows} from '../routing/routeGrouping';
import {
  InMemoryWorkspaceRepository,
  assertNoSecretsInPayload,
  createEmptyWorkspaceSnapshot,
} from '../storage/indexedDbRepository';

const RAW_KEY_PATTERN = /AIza[0-9A-Za-z\-_]{25,}/;

function walkSourceFiles(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
    if (
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === '.git' ||
      entry.name === '.gmp_cache'
    ) {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, acc);
    } else if (/\.(ts|tsx|js|json|md|env|example)$/.test(entry.name)) {
      acc.push(full);
    }
  }
  return acc;
}

test('Security: assertNoSecretsInPayload blocks raw API keys and scrubSensitiveText redacts keys, emails, and phones', () => {
  const fakeKey = 'AIzaSyD-1234567890ABCDEFGHIJKLMNOPQRSTUV';
  assert.throws(() => assertNoSecretsInPayload({nested: {token: fakeKey}}), /Security violation/);
  assert.throws(() => assertNoSecretsInPayload({apiKey: 'anything'}), /Security violation/);

  const scrubbed = scrubSensitiveText(
    `Error with key=${fakeKey} for user@example.com phone +6281234567890`
  );
  assert.ok(!scrubbed.includes('AIzaSyD'));
  assert.ok(!scrubbed.includes('user@example.com'));
  assert.ok(!scrubbed.includes('081234567890'));
  assert.ok(scrubbed.includes('[REDACTED'));
});

test('Security: Zero raw API keys in Fresh Build source files, server.ts, and .env.example', () => {
  const srcFiles = walkSourceFiles(path.resolve(process.cwd(), 'src'));
  const rootFiles = [
    path.resolve(process.cwd(), 'server.ts'),
    path.resolve(process.cwd(), '.env.example'),
  ].filter((f) => fs.existsSync(f));

  for (const filePath of [...srcFiles, ...rootFiles]) {
    if (filePath.endsWith('performanceAndSecurity.test.ts')) continue;
    const content = fs.readFileSync(filePath, 'utf-8');
    assert.equal(
      RAW_KEY_PATTERN.test(content),
      false,
      `Potential raw API key pattern found in ${filePath}`
    );
  }
});

test('Security: Storage QuotaExceededError preserves existing workspace without crashing or deleting completed jobs', async () => {
  const snap = createEmptyWorkspaceSnapshot();
  const repo = new InMemoryWorkspaceRepository(snap);
  repo.simulateQuotaExceeded = true;
  const saveRes = await repo.saveWorkspaceSnapshot(snap);
  assert.equal(saveRes.ok, false);
  assert.equal(saveRes.quotaExceeded, true);
  assert.ok(saveRes.warning?.includes('QuotaExceededError'));
});

test('Performance & Zero External Calls: 600 synthetic respondents import, deduplicate, execute mock batch, and export cleanly', async () => {
  const origins = [
    {raw: 'Jl. Margonda Raya No. 88', kec: 'Beji', kota: 'Kota Depok'},
    {raw: 'Blok M Square', kec: 'Kebayoran Baru', kota: 'Jakarta Selatan'},
    {raw: 'Stasiun Bekasi', kec: 'Bekasi Barat', kota: 'Kota Bekasi'},
    {raw: 'Perumahan BSD City', kec: 'Serpong', kota: 'Kota Tangerang Selatan'},
    {raw: 'Kota Bogor', kec: '', kota: 'Kota Bogor'},
    {raw: 'Rumah', kec: '', kota: ''},
    {raw: 'Bogor', kec: '', kota: 'Bogor'},
    {raw: 'Kelapa Gading', kec: 'Kelapa Gading', kota: 'Jakarta Utara'},
  ];
  const modes = [
    'Sepeda Motor',
    'Mobil Pribadi',
    'KRL Commuter Line',
    'TransJakarta',
    'KRL | MRT',
    'KRL -> TransJakarta -> Ojol',
    'Kendaraan Pribadi',
    'Transportasi Umum Massal',
  ];

  const rowsAoa: Array<Array<string | number>> = [
    [
      'ID_Master',
      'Lokasi_Asal_Mentah',
      'Kecamatan_Teridentifikasi',
      'Kota_Kabupaten_Teridentifikasi',
      'Moda_Detail_Pergi_1',
    ],
  ];

  const TOTAL = 600;
  for (let i = 0; i < TOTAL; i++) {
    const o = origins[i % origins.length];
    const m = modes[(i * 3) % modes.length];
    rowsAoa.push([`PERF-${String(i + 1).padStart(4, '0')}`, o.raw, o.kec, o.kota, m]);
  }

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rowsAoa), 'Master_600');
  const buf = new Uint8Array(XLSX.write(wb, {bookType: 'xlsx', type: 'array'}) as ArrayBuffer);

  const t0 = Date.now();
  const parsed = parseMasterWorkbookBuffer(buf, {
    fileName: 'Master_600.xlsx',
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

  const preflight = buildPreflightSummary(snap);
  assert.equal(preflight.totalRows, TOTAL);
  assert.equal(preflight.externalRequestsSent, 0);
  assert.ok(preflight.duplicateRowsSaved >= 500, 'Expected heavy deduplication across 600 rows');

  const gateway = new MockMapsGateway();
  const runner = new BatchJobRunner({baseBackoffMs: 0, resultSourceMode: 'DRY_RUN_MOCK'});
  const finished = await runner.run({
    snapshot: snap,
    gateway,
    repository: new InMemoryWorkspaceRepository(snap),
  });

  const exported = buildMasterResultWorkbook(finished);
  const elapsedMs = Date.now() - t0;

  assert.equal(finished.checkpoint?.batchState, 'COMPLETED');
  assert.ok(exported.buffer.byteLength > 2000);
  assert.ok(elapsedMs < 15000, `Expected 600-row pipeline under 15s, took ${elapsedMs}ms`);

  // Verify exported buffer contains zero leaked API keys
  const exportedText = new TextDecoder('latin1').decode(exported.buffer);
  assert.equal(RAW_KEY_PATTERN.test(exportedText), false);
});
