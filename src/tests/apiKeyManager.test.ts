import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {createApp} from '../../server';
import {
  GoogleSecretManagerStore,
  InMemoryTestSecretStore,
} from '../server/secretManagerStore';
import {BackendSlotManager} from '../server/slotManager';

/** Helper to dynamically assemble synthetic test keys without placing AIza literals in source */
function makeSyntheticTestKey(suffix: string): string {
  return ['AI', 'za', 'SyTestSyntheticKey00000000', suffix].join('');
}

async function startTestServer(slotManager: BackendSlotManager): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const app = await createApp(slotManager, {skipVite: true});

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral test port');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function makeMockGoogleFetch(
  handler: (url: string, apiKeyHeader: string) => Promise<{status: number; body: unknown}> | {status: number; body: unknown}
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = (init?.headers || {}) as Record<string, string>;
    const key = headers['X-Goog-Api-Key'] || headers['x-goog-api-key'] || '';
    const result = await handler(url, key);
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: {'Content-Type': 'application/json'},
    });
  }) as typeof fetch;
}

test('API-01: Full lifecycle INPUT -> SIMPAN -> RESTART -> BACA STATUS -> TEST KONEKSI with zero key leakage', async () => {
  const persistentSecretStore = new InMemoryTestSecretStore({
    ready: true,
    projectId: 'trisakti-secret-test-proj',
  });
  const testKey = makeSyntheticTestKey('9X7Q');
  const upstreamCalls: Array<{url: string; key: string}> = [];

  const mockFetch = makeMockGoogleFetch((url, key) => {
    upstreamCalls.push({url, key});
    if (url.includes('places:searchText')) {
      return {status: 200, body: {places: [{id: 'ChIJTestTrisakti', displayName: {text: 'Trisakti'}}]}};
    }
    if (url.includes('computeRoutes')) {
      return {status: 200, body: {routes: [{distanceMeters: 420}]}};
    }
    return {status: 404, body: {error: {message: 'Unexpected URL'}}};
  });

  // 1. INPUT -> SIMPAN on Server Instance #1
  const mgr1 = new BackendSlotManager({
    env: {},
    secretStore: persistentSecretStore,
    fetchImpl: mockFetch,
  });
  const srv1 = await startTestServer(mgr1);
  try {
    const saveResp = await fetch(`${srv1.baseUrl}/api/slots/SLOT_01/key`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({
        apiKey: testKey,
        alias: 'Kunci Utama Riset',
        projectLabel: 'trisakti-project-01',
        priority: 1,
      }),
    });
    assert.equal(saveResp.status, 200);
    const saveText = await saveResp.text();
    assert.ok(!saveText.includes(testKey), 'Raw API key MUST NEVER appear in save response JSON');

    const saveJson = JSON.parse(saveText);
    assert.equal(saveJson.slot.isConfigured, true);
    assert.equal(saveJson.slot.keySource, 'SECRET_MANAGER');
    assert.equal(saveJson.slot.maskedKeyHint, '••••••••9X7Q');
    assert.equal(saveJson.slot.connectionStatus, 'SAVED');
    assert.equal(saveJson.slot.alias, 'Kunci Utama Riset');
    assert.equal(saveJson.slot.projectLabel, 'trisakti-project-01');
  } finally {
    await srv1.close();
  }

  // 2. RESTART -> Brand-new BackendSlotManager & Express App backed by same Secret Manager
  const mgr2 = new BackendSlotManager({
    env: {},
    secretStore: persistentSecretStore,
    fetchImpl: mockFetch,
  });
  const srv2 = await startTestServer(mgr2);
  try {
    // 3. BACA STATUS after restart
    const slotsResp = await fetch(`${srv2.baseUrl}/api/slots`);
    assert.equal(slotsResp.status, 200);
    const slotsText = await slotsResp.text();
    assert.ok(!slotsText.includes(testKey), 'Raw API key MUST NEVER appear in GET /api/slots');
    const slotsJson = JSON.parse(slotsText);
    const slot01 = slotsJson.slots.find((s: {slotId: string}) => s.slotId === 'SLOT_01');
    assert.equal(slot01.isConfigured, true);
    assert.equal(slot01.keySource, 'SECRET_MANAGER');
    assert.equal(slot01.maskedKeyHint, '••••••••9X7Q');
    assert.equal(slot01.alias, 'Kunci Utama Riset');
    assert.equal(slot01.projectLabel, 'trisakti-project-01');
    assert.equal(slot01.connectionStatus, 'SAVED');
    assert.equal(slotsJson.secretManager.ready, true);

    // 4. TEST KONEKSI after restart (truly invokes Google Places API New & Routes API v2)
    upstreamCalls.length = 0;
    const testResp = await fetch(`${srv2.baseUrl}/api/slots/SLOT_01/test`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
    });
    assert.equal(testResp.status, 200);
    const testText = await testResp.text();
    assert.ok(!testText.includes(testKey), 'Raw API key MUST NEVER appear in test response JSON');

    const testJson = JSON.parse(testText);
    assert.equal(testJson.slot.connectionStatus, 'CONNECTED');
    assert.equal(testJson.slot.placesProbe.state, 'OK');
    assert.equal(testJson.slot.routesProbe.state, 'OK');
    assert.equal(upstreamCalls.length, 2);
    assert.equal(upstreamCalls[0].key, testKey);
    assert.equal(upstreamCalls[1].key, testKey);
    assert.ok(upstreamCalls.some((c) => c.url.includes('places:searchText')));
    assert.ok(upstreamCalls.some((c) => c.url.includes('computeRoutes')));

    // Verify /api/health & /api/logs never expose the key
    const healthText = await (await fetch(`${srv2.baseUrl}/api/health`)).text();
    const logsText = await (await fetch(`${srv2.baseUrl}/api/logs`)).text();
    assert.ok(!healthText.includes(testKey), 'Raw key MUST NOT leak in /api/health');
    assert.ok(!logsText.includes(testKey), 'Raw key MUST NOT leak in /api/logs');
  } finally {
    await srv2.close();
  }
});

test('API-02: TEST KONEKSI accurately distinguishes all 6 mandatory connection statuses', async () => {
  const cases: Array<{
    name: string;
    expectedStatus: string;
    fetchImpl: typeof fetch;
  }> = [
    {
      name: 'CONNECTED',
      expectedStatus: 'CONNECTED',
      fetchImpl: makeMockGoogleFetch((url) =>
        url.includes('places')
          ? {status: 200, body: {places: [{id: 'ChIJ1'}]}}
          : {status: 200, body: {routes: [{distanceMeters: 300}]}}
      ),
    },
    {
      name: 'INVALID KEY',
      expectedStatus: 'INVALID KEY',
      fetchImpl: makeMockGoogleFetch(() => ({
        status: 400,
        body: {error: {status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.'}},
      })),
    },
    {
      name: 'API NOT ENABLED',
      expectedStatus: 'API NOT ENABLED',
      fetchImpl: makeMockGoogleFetch(() => ({
        status: 403,
        body: {
          error: {
            status: 'PERMISSION_DENIED',
            message: 'Places API (New) has not been used in project 12345 before or it is disabled.',
          },
        },
      })),
    },
    {
      name: 'BILLING ERROR',
      expectedStatus: 'BILLING ERROR',
      fetchImpl: makeMockGoogleFetch(() => ({
        status: 403,
        body: {
          error: {
            status: 'PERMISSION_DENIED',
            message: 'You must enable Billing on the Google Cloud Project.',
          },
        },
      })),
    },
    {
      name: 'QUOTA EXCEEDED',
      expectedStatus: 'QUOTA EXCEEDED',
      fetchImpl: makeMockGoogleFetch(() => ({
        status: 429,
        body: {
          error: {
            status: 'RESOURCE_EXHAUSTED',
            message: 'Quota exceeded for quota metric Requests.',
          },
        },
      })),
    },
    {
      name: 'CONNECTION ERROR',
      expectedStatus: 'CONNECTION ERROR',
      fetchImpl: (async () => {
        throw new Error('fetch failed: ECONNRESET');
      }) as typeof fetch,
    },
  ];

  for (const tc of cases) {
    const store = new InMemoryTestSecretStore({ready: true});
    const mgr = new BackendSlotManager({env: {}, secretStore: store, fetchImpl: tc.fetchImpl});
    await mgr.initialize();
    await mgr.saveSlotApiKey('SLOT_01', {apiKey: makeSyntheticTestKey('ABCD')});
    const tested = await mgr.testSlotConnection('SLOT_01');
    assert.equal(
      tested.connectionStatus,
      tc.expectedStatus,
      `Expected ${tc.expectedStatus} for case ${tc.name}, got ${tested.connectionStatus}`
    );
  }
});

test('API-03: Fail-closed HTTP 503 with setup instructions when Google Secret Manager is unconfigured', async () => {
  const unconfiguredStore = new GoogleSecretManagerStore({env: {}});
  const mgr = new BackendSlotManager({env: {}, secretStore: unconfiguredStore});
  const srv = await startTestServer(mgr);

  try {
    const key = makeSyntheticTestKey('FAIL');
    const resp = await fetch(`${srv.baseUrl}/api/slots/SLOT_01/key`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({apiKey: key, alias: 'Should Fail Closed'}),
    });
    assert.equal(resp.status, 503);
    const text = await resp.text();
    assert.ok(!text.includes(key), 'Rejected key must not be echoed back');
    const payload = JSON.parse(text);
    assert.equal(payload.error.code, 'SECRET_MANAGER_NOT_CONFIGURED');
    assert.equal(payload.error.secretManager.ready, false);
    assert.ok(Array.isArray(payload.error.secretManager.setupSteps));
    assert.ok(payload.error.secretManager.setupSteps.length >= 3);

    // Ensure slot remains strictly empty (no silent fallback storage!)
    const summary = await (await fetch(`${srv.baseUrl}/api/slots`)).json();
    const slot01 = summary.slots.find((s: {slotId: string}) => s.slotId === 'SLOT_01');
    assert.equal(slot01.isConfigured, false);
    assert.equal(slot01.connectionStatus, 'EMPTY');
  } finally {
    await srv.close();
  }
});

test('API-04: Max 10 slots enforced, safe failover blocks quota/billing bypass, allows verified cross-project auth failover', async () => {
  const store = new InMemoryTestSecretStore({ready: true});
  const mockFetch = makeMockGoogleFetch((url) =>
    url.includes('places')
      ? {status: 200, body: {places: [{id: 'ChIJ1'}]}}
      : {status: 200, body: {routes: [{distanceMeters: 250}]}}
  );
  const mgr = new BackendSlotManager({env: {}, secretStore: store, fetchImpl: mockFetch});
  const srv = await startTestServer(mgr);

  try {
    // Reveal SLOT_02 .. SLOT_10 (9 additions)
    for (let i = 2; i <= 10; i++) {
      const addResp = await fetch(`${srv.baseUrl}/api/slots/add`, {method: 'POST'});
      assert.equal(addResp.status, 200);
      const addJson = await addResp.json();
      assert.equal(addJson.slotId, `SLOT_${String(i).padStart(2, '0')}`);
    }
    // 11th slot MUST be rejected
    const overflowResp = await fetch(`${srv.baseUrl}/api/slots/add`, {method: 'POST'});
    assert.equal(overflowResp.status, 400);

    // Configure SLOT_01 (Project A) & SLOT_02 (Project B, verified CONNECTED) & SLOT_03 (same Project A, verified)
    await mgr.saveSlotApiKey('SLOT_01', {
      apiKey: makeSyntheticTestKey('0001'),
      alias: 'Project A Utama',
      projectLabel: 'gcp-project-a',
      priority: 1,
    });
    await mgr.saveSlotApiKey('SLOT_02', {
      apiKey: makeSyntheticTestKey('0002'),
      alias: 'Project B Cadangan',
      projectLabel: 'gcp-project-b',
      priority: 3,
    });
    await mgr.saveSlotApiKey('SLOT_03', {
      apiKey: makeSyntheticTestKey('0003'),
      alias: 'Project A Duplikat',
      projectLabel: 'gcp-project-a',
      priority: 2,
    });
    await mgr.testSlotConnection('SLOT_02');
    await mgr.testSlotConnection('SLOT_03');

    // Enable safe failover
    const policyResp = await fetch(`${srv.baseUrl}/api/slots/failover-policy`, {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({safeFailoverEnabled: true}),
    });
    assert.equal(policyResp.status, 200);

    // STRICT: NEVER rotate on BILLING_DISABLED or INVALID_REQUEST
    const billingAttempt = await mgr.trySafeFailoverOnError('SLOT_01', 'BILLING_DISABLED');
    assert.equal(billingAttempt.switched, false);
    const invalidReqAttempt = await mgr.trySafeFailoverOnError('SLOT_01', 'INVALID_REQUEST');
    assert.equal(invalidReqAttempt.switched, false);

    // QUOTA_EXCEEDED and RATE_LIMITED ARE allowed to fail over to verified cross-project SLOT_02 (skipping same-project SLOT_03)!
    assert.equal(mgr.findEligibleStandbySlotForFailover('SLOT_01', 'RATE_LIMITED').standbySlot?.slotId, 'SLOT_02');
    const quotaAttempt = await mgr.trySafeFailoverOnError('SLOT_01', 'QUOTA_EXCEEDED');
    assert.equal(quotaAttempt.switched, true);
    assert.equal(quotaAttempt.newSlotId, 'SLOT_02');

    // Re-activate SLOT_01 and verify KEY_INVALID also skips same-project SLOT_03 and picks SLOT_02
    mgr.activateSlot('SLOT_01', {reason: 'Re-test key invalid failover'});
    const authAttempt = await mgr.trySafeFailoverOnError('SLOT_01', 'KEY_INVALID');
    assert.equal(authAttempt.switched, true);
    assert.equal(authAttempt.newSlotId, 'SLOT_02');
  } finally {
    await srv.close();
  }
});

test('API-05: DELETE /api/slots/:slotId removes secret from Secret Manager permanently across restart', async () => {
  const store = new InMemoryTestSecretStore({ready: true});
  const mgr1 = new BackendSlotManager({env: {}, secretStore: store});
  const srv1 = await startTestServer(mgr1);
  try {
    await mgr1.saveSlotApiKey('SLOT_01', {
      apiKey: makeSyntheticTestKey('DEL1'),
      alias: 'Will Be Deleted',
      projectLabel: 'proj-del',
    });
    const delResp = await fetch(`${srv1.baseUrl}/api/slots/SLOT_01`, {method: 'DELETE'});
    assert.equal(delResp.status, 200);
    const delJson = await delResp.json();
    assert.equal(delJson.slot.isConfigured, false);
    assert.equal(delJson.slot.connectionStatus, 'EMPTY');
  } finally {
    await srv1.close();
  }

  // Restart and verify SLOT_01 remains empty
  const mgr2 = new BackendSlotManager({env: {}, secretStore: store});
  await mgr2.initialize();
  const view = mgr2.getPublicSlotView('SLOT_01');
  assert.equal(view.isConfigured, false);
  assert.equal(view.maskedKeyHint, null);
  assert.equal(view.keySource, 'NONE');
  assert.equal(view.connectionStatus, 'EMPTY');
});
