import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {createApp} from '../../server';
import {
  BatchJobRunner,
  computeDashboardProgressSummary,
  countRecoverableHeldTransitRoutes,
  rebuildQueueAndCheckpoint,
  reprocessHeldTransitRoutes,
} from '../automation/jobScheduler';
import {
  ALGORITHM_VERSION,
  TRANSIT_REGISTRY_VERSION,
  type PersistedWorkspaceSnapshot,
  type RouteGroupResult,
} from '../domain/types';
import {parseMasterWorkbookBuffer} from '../importers/masterImporter';
import {verifyTransitServiceEvidence} from '../intelligence/transitRegistry';
import {
  applyPortableCheckpointImport,
  exportPortableCheckpointWorkbook,
  previewPortableCheckpointImport,
} from '../portable/portableCheckpointService';
import {
  DEFAULT_TRISAKTI_DESTINATION,
  ServerProxyMapsGateway,
} from '../provider/googleMapsGateway';
import {buildRouteGroupsFromRows} from '../routing/routeGrouping';
import {InMemoryTestSecretStore} from '../server/secretManagerStore';
import {BackendSlotManager} from '../server/slotManager';
import {
  InMemoryWorkspaceRepository,
  createEmptyWorkspaceSnapshot,
} from '../storage/indexedDbRepository';

function makeSyntheticTestKey(suffix: string): string {
  return ['AI', 'za', 'SyTestSyntheticKey00000000', suffix].join('');
}

async function startMockProxyServer(
  upstreamHandler: (url: string, body: Record<string, unknown>) => {status: number; body: unknown}
): Promise<{
  baseUrl: string;
  slotManager: BackendSlotManager;
  close: () => Promise<void>;
}> {
  const secretStore = new InMemoryTestSecretStore({
    ready: true,
    projectId: 'trisakti-master-patch-test',
  });
  const testKey = makeSyntheticTestKey('MP01');

  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let parsedBody: Record<string, unknown> = {};
    if (typeof init?.body === 'string') {
      try {
        parsedBody = JSON.parse(init.body) as Record<string, unknown>;
      } catch {
        parsedBody = {};
      }
    }
    const result = upstreamHandler(url, parsedBody);
    return new Response(JSON.stringify(result.body), {
      status: result.status,
      headers: {'Content-Type': 'application/json'},
    });
  }) as typeof fetch;

  const slotManager = new BackendSlotManager({
    env: {},
    secretStore,
    fetchImpl,
  });
  await slotManager.initialize();
  await slotManager.saveSlotApiKey('SLOT_01', {
    apiKey: testKey,
    alias: 'Master Patch Test Slot',
    projectLabel: 'trisakti-test-proj-01',
    priority: 1,
  });

  const app = await createApp(slotManager, {skipVite: true});
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind test server');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    slotManager,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

function buildSnapshotFromCsv(csvText: string, fileName = 'master-patch.csv'): PersistedWorkspaceSnapshot {
  const base = createEmptyWorkspaceSnapshot();
  const buf = Buffer.from(csvText, 'utf8');
  const parsed = parseMasterWorkbookBuffer(buf, {
    fileName,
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

test('TEST A: M-002 (Kabupaten Tangerang CITY_PROXY + Sepeda Motor -> KRL Commuter Line) evaluates multiple KRL stations and selects shortest total network distance', async () => {
  const computeRouteCalls: Array<{travelMode: string; originLat?: number; destLat?: number}> = [];
  const srv = await startMockProxyServer((url, body) => {
    if (url.includes('places:searchText')) {
      return {
        status: 200,
        body: {
          places: [
            {
              id: 'ChIJKabTangerangProxy',
              displayName: {text: 'Kabupaten Tangerang (Tigaraksa)'},
              formattedAddress: 'Tigaraksa, Kabupaten Tangerang, Banten, Indonesia',
              location: {latitude: -6.2655, longitude: 106.4732},
            },
          ],
        },
      };
    }

    if (url.includes('computeRoutes')) {
      const travelMode = String(body.travelMode || '');
      const originLoc = (body.origin as {location?: {latLng?: {latitude: number; longitude: number}}})?.location?.latLng;
      const destLoc = (body.destination as {location?: {latLng?: {latitude: number; longitude: number}}})?.location?.latLng;
      computeRouteCalls.push({
        travelMode,
        originLat: originLoc?.latitude,
        destLat: destLoc?.latitude,
      });

      if (travelMode === 'TWO_WHEELER') {
        const destLat = destLoc?.latitude || 0;
        let dist = 9500;
        if (Math.abs(destLat - -6.3075) < 0.004) dist = 7800; // Stasiun KRL Tigaraksa
        else if (Math.abs(destLat - -6.3198) < 0.004) dist = 9200; // Stasiun KRL Cikoya
        else if (Math.abs(destLat - -6.3298) < 0.004) dist = 5400; // Stasiun KRL Daru (shortest!)
        return {
          status: 200,
          body: {
            routes: [{distanceMeters: dist, duration: '900s', legs: [{distanceMeters: dist, duration: '900s', steps: [{travelMode: 'TWO_WHEELER', distanceMeters: dist}]}]}],
          },
        };
      }

      if (travelMode === 'TRANSIT') {
        const originLat = originLoc?.latitude || 0;
        let depStop = 'Stasiun Tigaraksa';
        let dist = 42100;
        if (Math.abs(originLat - -6.3075) < 0.004) {
          depStop = 'Stasiun Tigaraksa';
          dist = 41500;
        } else if (Math.abs(originLat - -6.3198) < 0.004) {
          depStop = 'Stasiun Cikoya';
          dist = 43200;
        } else if (Math.abs(originLat - -6.3298) < 0.004) {
          depStop = 'Stasiun Daru';
          dist = 39800;
        }
        return {
          status: 200,
          body: {
            routes: [
              {
                distanceMeters: dist,
                duration: '4200s',
                legs: [
                  {
                    distanceMeters: dist,
                    duration: '4200s',
                    steps: [
                      {
                        travelMode: 'TRANSIT',
                        distanceMeters: dist - 600,
                        transitDetails: {
                          stopDetails: {
                            departureStop: {name: depStop},
                            arrivalStop: {name: 'Stasiun Grogol'},
                          },
                          transitLine: {
                            agencies: [{name: 'KAI Commuter'}],
                            name: 'Commuter Line Rangkasbitung',
                            nameShort: 'R',
                            vehicle: {type: 'COMMUTER_TRAIN', name: {text: 'Commuter train'}},
                          },
                        },
                      },
                      {travelMode: 'WALK', distanceMeters: 600},
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
    }
    return {status: 404, body: {error: {message: 'Unknown route'}}};
  });

  try {
    const gateway = new ServerProxyMapsGateway(srv.baseUrl);
    const snapshot = buildSnapshotFromCsv(
      'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
        'M-002,,,Kabupaten Tangerang,Sepeda Motor -> KRL Commuter Line\n'
    );
    const m002 = snapshot.rows[0];
    assert.equal(m002.geoResolution.precisionClass, 'CITY_PROXY');
    assert.equal(m002.modePlan.segments.length, 2);
    assert.equal(m002.modePlan.segments[0].granularRole, 'PRIVATE_FEEDER');
    assert.equal(m002.modePlan.segments[1].granularRole, 'PUBLIC_TRANSPORT_TRUNK');

    const repo = new InMemoryWorkspaceRepository(snapshot);
    const runner = new BatchJobRunner({resultSourceMode: 'GOOGLE_MAPS_LIVE', baseBackoffMs: 10});
    const out = await runner.run({snapshot, gateway, repository: repo});

    const result = out.results[m002.routeFingerprint];
    assert.ok(result, 'M-002 result must exist');
    assert.equal(result.status, 'BERHASIL_DENGAN_PROKSI');
    assert.equal(result.observedModeDistanceMeters, 5400 + 39800);
    assert.equal(result.inferredAccessDistanceMeters, 9500);
    assert.equal(result.totalDistanceMeters, 5400 + 39800 + 9500);
    assert.equal(result.segments.length, 3);
    assert.equal(result.segments[0].distanceMeters, 5400);
    assert.equal(result.segments[1].distanceMeters, 39800);
    assert.equal(result.segments[2].distanceMeters, 9500);
    assert.equal(result.segments[2].modeEvidence, 'INFERRED_LAST_MILE');
    assert.equal(result.segments[1].serviceVerificationStatus, 'VERIFIED');
    assert.equal(result.segments[1].transferVerificationStatus, 'VERIFIED_TRANSFER');
    assert.equal(result.segments[1].hubVerificationTier, 'VERIFIED_PROVIDER_ROUTE');
    assert.ok(result.selectionAudit?.evaluatedHubCandidates && result.selectionAudit.evaluatedHubCandidates.length >= 2);
    const selectedHub = result.selectionAudit!.evaluatedHubCandidates!.find((h) => h.selected);
    assert.ok(selectedHub);
    assert.ok(selectedHub.hubName.includes('Daru'), `Expected Daru, got ${selectedHub.hubName}`);
    assert.ok(computeRouteCalls.length >= 4, 'Evaluates multiple station candidates');
  } finally {
    await srv.close();
  }
});

test('TEST B: Sanitized Google Routes API v2 KRL JSON with empty agencies + COMMUTER_TRAIN + KRL station corridor passes layered verification', async () => {
  const check = verifyTransitServiceEvidence({
    expectedModeId: 'KRL_COMMUTER',
    observedSteps: [
      {
        travelMode: 'TRANSIT',
        vehicleType: 'COMMUTER_TRAIN',
        agencyName: '',
        lineName: 'Kereta Commuter',
        departureStop: 'Stasiun Tigaraksa',
        arrivalStop: 'Stasiun Grogol',
      },
    ],
  });
  assert.equal(check.verified, true);
  assert.ok(
    check.tier === 'VERIFIED_STATION_CORRIDOR' || check.tier === 'VERIFIED_LINE',
    `Expected strong layered tier, got ${check.tier}`
  );
  assert.ok(check.evidenceMatched.length >= 1);

  const srv = await startMockProxyServer((url) => {
    if (url.includes('places:searchText')) {
      return {
        status: 200,
        body: {
          places: [
            {
              id: 'ChIJTigaraksaStationArea',
              displayName: {text: 'Perumahan Tigaraksa'},
              formattedAddress: 'Tigaraksa, Tangerang, Banten',
              location: {latitude: -6.27, longitude: 106.48},
            },
          ],
        },
      };
    }
    return {
      status: 200,
      body: {
        routes: [
          {
            distanceMeters: 41800,
            duration: '4100s',
            legs: [
              {
                distanceMeters: 41800,
                duration: '4100s',
                steps: [
                  {
                    travelMode: 'TRANSIT',
                    distanceMeters: 41000,
                    transitDetails: {
                      stopDetails: {
                        departureStop: {name: 'Stasiun Tigaraksa'},
                        arrivalStop: {name: 'Stasiun Tanah Abang'},
                      },
                      transitLine: {
                        agencies: [],
                        name: 'Rangkasbitung Line',
                        nameShort: 'R',
                        vehicle: {type: 'COMMUTER_TRAIN', name: {text: 'Commuter train'}},
                      },
                    },
                  },
                  {travelMode: 'WALK', distanceMeters: 800},
                ],
              },
            ],
          },
        ],
      },
    };
  });

  try {
    const gateway = new ServerProxyMapsGateway(srv.baseUrl);
    const snapshot = buildSnapshotFromCsv(
      'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
        'M-KRL-EMPTY-AGENCY,Perumahan Tigaraksa,Tigaraksa,Kabupaten Tangerang,KRL Commuter Line\n'
    );
    const row = snapshot.rows[0];
    const repo = new InMemoryWorkspaceRepository(snapshot);
    const runner = new BatchJobRunner({resultSourceMode: 'GOOGLE_MAPS_LIVE', baseBackoffMs: 10});
    const out = await runner.run({snapshot, gateway, repository: repo});
    const res = out.results[row.routeFingerprint];
    assert.ok(res);
    assert.equal(res.status, 'BERHASIL_GOOGLE_MAPS');
    assert.equal(res.totalDistanceMeters, 41800);
    assert.equal(res.segments[0].serviceVerificationStatus, 'VERIFIED');
    assert.equal(res.segments[0].departureStopObserved, 'Stasiun Tigaraksa');
    assert.equal(res.segments[0].arrivalStopObserved, 'Stasiun Tanah Abang');
  } finally {
    await srv.close();
  }
});

test('TEST C: Bare RAIL + generic "Kereta" + bare "Stasiun A/B" rejected as SERVICE_UNVERIFIED with explicit missing evidence', async () => {
  const srv = await startMockProxyServer((url) => {
    if (url.includes('places:searchText')) {
      return {
        status: 200,
        body: {
          places: [
            {
              id: 'ChIJTestOriginC',
              displayName: {text: 'Jl. Kemanggisan Raya No. 12'},
              formattedAddress: 'Jl. Kemanggisan Raya No. 12, Jakarta Barat',
              location: {latitude: -6.19, longitude: 106.78},
            },
          ],
        },
      };
    }
    return {
      status: 200,
      body: {
        routes: [
          {
            distanceMeters: 15200,
            duration: '1900s',
            legs: [
              {
                distanceMeters: 15200,
                duration: '1900s',
                steps: [
                  {
                    travelMode: 'TRANSIT',
                    distanceMeters: 14500,
                    transitDetails: {
                      stopDetails: {
                        departureStop: {name: 'Stasiun A'},
                        arrivalStop: {name: 'Stasiun B'},
                      },
                      transitLine: {
                        agencies: [],
                        name: 'Kereta',
                        vehicle: {type: 'RAIL', name: {text: 'Train'}},
                      },
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    };
  });

  try {
    const gateway = new ServerProxyMapsGateway(srv.baseUrl);
    const snapshot = buildSnapshotFromCsv(
      'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
        'M-BARE-RAIL,Jl. Kemanggisan Raya No. 12,Palmerah,Jakarta Barat,KRL Commuter Line\n'
    );
    const row = snapshot.rows[0];
    const repo = new InMemoryWorkspaceRepository(snapshot);
    const runner = new BatchJobRunner({resultSourceMode: 'GOOGLE_MAPS_LIVE', baseBackoffMs: 10});
    const out = await runner.run({snapshot, gateway, repository: repo});
    const res = out.results[row.routeFingerprint];
    assert.ok(res);
    assert.equal(res.status, 'SERVICE_UNVERIFIED');
    assert.equal(res.totalDistanceMeters, null);
    assert.equal(res.segments[0].serviceVerificationStatus, 'SERVICE_UNVERIFIED');
    assert.equal(res.segments[0].serviceVerificationTier, 'SERVICE_UNVERIFIED');
    assert.ok((res.segments[0].serviceMissingEvidence || []).length > 0);
    assert.ok((res.segments[0].unverifiedCandidateEvidence || []).length > 0);
  } finally {
    await srv.close();
  }
});

test('TEST D: Import Paket Lanjutan XLSX with held SERVICE_UNVERIFIED M-002 + COMPLETED_VALID -> reprocessHeldTransitRoutes -> execute via HTTP ServerProxyMapsGateway', async () => {
  const sourceSnapshot = buildSnapshotFromCsv(
    'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
      'M-001,Jl. Tomang Raya No. 10,Grogol Petamburan,Jakarta Barat,Mobil\n' +
      'M-002,,,Kabupaten Tangerang,Sepeda Motor -> KRL Commuter Line\n',
    'source_paket.csv'
  );
  const m001 = sourceSnapshot.rows[0];
  const m002 = sourceSnapshot.rows[1];

  const nowIso = new Date().toISOString();
  const futureIso = new Date(Date.now() + 20 * 24 * 60 * 60 * 1000).toISOString();
  const depKey = sourceSnapshot.routeGroups[0].departureProfileKey;

  const validM001Result: RouteGroupResult = {
    routeGroupId: m001.routeGroupId,
    routeFingerprint: m001.routeFingerprint,
    status: 'BERHASIL_GOOGLE_MAPS',
    source: 'GOOGLE_MAPS_LIVE',
    cacheLayerHit: 'LAYER_4_GOOGLE_MAPS_LIVE',
    resolvedOrigin: {
      placeId: 'ChIJTomang10',
      displayName: 'Jl. Tomang Raya No. 10',
      formattedAddress: 'Jl. Tomang Raya No. 10, Jakarta Barat',
      lat: -6.175,
      lng: 106.798,
      precision: 'EXACT_ADDRESS',
      source: 'GOOGLE_PLACES_API',
      retrievedAt: nowIso,
      expiresAt: futureIso,
    },
    destination: DEFAULT_TRISAKTI_DESTINATION,
    totalDistanceMeters: 3100,
    totalDistanceKm: 3.1,
    transitDistanceMeters: 0,
    walkingDistanceMeters: 0,
    durationSecondsInfoOnly: 480,
    segments: [
      {
        segmentIndex: 1,
        rawModeText: 'Mobil',
        canonicalModeId: 'MOBIL_PRIBADI',
        segmentRole: 'MAIN_MODE',
        granularRole: 'SINGLE_MAIN_MODE',
        serviceCategory: 'PRIVATE_VEHICLE',
        serviceId: null,
        serviceNameObserved: 'Mobil Pribadi',
        agencyNameObserved: null,
        lineNameObserved: null,
        originLabel: 'Jl. Tomang Raya No. 10, Jakarta Barat',
        destinationLabel: DEFAULT_TRISAKTI_DESTINATION.formattedAddress,
        distanceMeters: 3100,
        walkingAccessMeters: 0,
        transitDistanceMeters: 0,
        durationSeconds: 480,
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
    expiresAt: futureIso,
    policyVersion: sourceSnapshot.settings.policy.policyVersion,
    algorithmVersion: ALGORITHM_VERSION,
    providerSchemaVersion: 'routes-v2',
    transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
    departureProfileKey: depKey,
    humanReason: 'Hasil valid eksisting.',
    notes: [],
  };

  const heldM002Result: RouteGroupResult = {
    routeGroupId: m002.routeGroupId,
    routeFingerprint: m002.routeFingerprint,
    status: 'SERVICE_UNVERIFIED',
    source: 'GOOGLE_MAPS_LIVE',
    resolvedOrigin: null,
    destination: DEFAULT_TRISAKTI_DESTINATION,
    totalDistanceMeters: null,
    totalDistanceKm: null,
    transitDistanceMeters: null,
    walkingDistanceMeters: null,
    durationSecondsInfoOnly: null,
    segments: [
      {
        segmentIndex: 1,
        rawModeText: 'Sepeda Motor',
        canonicalModeId: 'SEPEDA_MOTOR',
        segmentRole: 'ACCESS_FEEDER',
        granularRole: 'PRIVATE_FEEDER',
        serviceCategory: 'PRIVATE_VEHICLE',
        serviceId: null,
        serviceNameObserved: 'Sepeda Motor',
        agencyNameObserved: null,
        lineNameObserved: null,
        originLabel: 'Kabupaten Tangerang',
        destinationLabel: 'Stasiun Daru',
        distanceMeters: 5400,
        walkingAccessMeters: 0,
        transitDistanceMeters: 0,
        durationSeconds: 600,
        source: 'GOOGLE_MAPS_LIVE',
        serviceVerificationStatus: 'NOT_APPLICABLE',
        transferVerificationStatus: 'NOT_APPLICABLE',
        transferHubName: null,
        transferNote: null,
        status: 'COMPLETED',
        errorMessage: null,
      },
      {
        segmentIndex: 2,
        rawModeText: 'KRL Commuter Line',
        canonicalModeId: 'KRL_COMMUTER',
        segmentRole: 'MAIN_MODE',
        granularRole: 'PUBLIC_TRANSPORT_TRUNK',
        serviceCategory: 'RAIL_MASS_TRANSIT',
        serviceId: 'kci_krl_commuter',
        serviceNameObserved: 'KRL Commuter Line',
        agencyNameObserved: null,
        lineNameObserved: null,
        originLabel: 'Stasiun Daru',
        destinationLabel: DEFAULT_TRISAKTI_DESTINATION.formattedAddress,
        distanceMeters: null,
        walkingAccessMeters: null,
        transitDistanceMeters: null,
        durationSeconds: null,
        source: 'GOOGLE_MAPS_LIVE',
        serviceVerificationStatus: 'SERVICE_UNVERIFIED',
        serviceVerificationTier: 'SERVICE_UNVERIFIED',
        transferVerificationStatus: 'NOT_APPLICABLE',
        transferHubName: 'Stasiun Daru',
        transferNote: null,
        status: 'FAILED',
        errorMessage: 'Agency kosong pada versi sebelumnya.',
      },
    ],
    selectionAudit: null,
    calculatedAt: nowIso,
    expiresAt: null,
    policyVersion: sourceSnapshot.settings.policy.policyVersion,
    algorithmVersion: ALGORITHM_VERSION,
    providerSchemaVersion: 'routes-v2',
    transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
    departureProfileKey: depKey,
    humanReason: 'Layanan KRL tertahan pada versi lama.',
    notes: [],
  };

  sourceSnapshot.results[m001.routeFingerprint] = validM001Result;
  sourceSnapshot.results[m002.routeFingerprint] = heldM002Result;
  sourceSnapshot.jobs[m001.routeGroupId].status = 'COMPLETED';
  sourceSnapshot.jobs[m002.routeGroupId].status = 'NEEDS_REVIEW';

  const exported = exportPortableCheckpointWorkbook(sourceSnapshot, {
    exportLicensePolicy: 'TEMPORARY_CHECKPOINT_30D',
  });

  const fresh = createEmptyWorkspaceSnapshot();
  const preview = previewPortableCheckpointImport({
    buffer: exported.buffer,
    fileName: exported.fileName,
    activeSnapshot: fresh,
  });
  const imported = applyPortableCheckpointImport({
    preview,
    activeSnapshot: fresh,
  });

  assert.equal(imported.skippedCompletedValid, 1);
  assert.equal(countRecoverableHeldTransitRoutes(imported.snapshot).heldRespondentCount, 1);

  const unlocked = reprocessHeldTransitRoutes(imported.snapshot);
  assert.equal(unlocked.unlockedGroupCount, 1);
  assert.equal(unlocked.unlockedRespondentCount, 1);
  assert.equal(unlocked.snapshot.jobs[m002.routeGroupId].status, 'QUEUED');
  assert.equal(unlocked.snapshot.results[m001.routeFingerprint]?.totalDistanceMeters, 3100);

  let m001Called = false;
  const srv = await startMockProxyServer((url, body) => {
    if (url.includes('places:searchText')) {
      const q = String(body.textQuery || '');
      if (q.toLowerCase().includes('tomang')) m001Called = true;
      return {
        status: 200,
        body: {
          places: [
            {
              id: 'ChIJKabTangerangD',
              displayName: {text: 'Kabupaten Tangerang'},
              formattedAddress: 'Tigaraksa, Kabupaten Tangerang',
              location: {latitude: -6.2655, longitude: 106.4732},
            },
          ],
        },
      };
    }
    const mode = String(body.travelMode || '');
    if (mode === 'TWO_WHEELER') {
      return {
        status: 200,
        body: {routes: [{distanceMeters: 5400, duration: '700s', legs: [{distanceMeters: 5400, steps: [{travelMode: 'TWO_WHEELER', distanceMeters: 5400}]}]}]},
      };
    }
    return {
      status: 200,
      body: {
        routes: [
          {
            distanceMeters: 39800,
            duration: '3900s',
            legs: [
              {
                distanceMeters: 39800,
                steps: [
                  {
                    travelMode: 'TRANSIT',
                    distanceMeters: 39200,
                    transitDetails: {
                      stopDetails: {
                        departureStop: {name: 'Stasiun Daru'},
                        arrivalStop: {name: 'Stasiun Grogol'},
                      },
                      transitLine: {
                        agencies: [{name: 'KAI Commuter'}],
                        name: 'Commuter Line Rangkasbitung',
                        vehicle: {type: 'COMMUTER_TRAIN'},
                      },
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    };
  });

  try {
    const gateway = new ServerProxyMapsGateway(srv.baseUrl);
    const repo = new InMemoryWorkspaceRepository(unlocked.snapshot);
    const runner = new BatchJobRunner({resultSourceMode: 'GOOGLE_MAPS_LIVE', baseBackoffMs: 10});
    const finalSnap = await runner.run({
      snapshot: unlocked.snapshot,
      gateway,
      repository: repo,
    });

    assert.equal(m001Called, false, 'Existing COMPLETED_VALID respondent M-001 must cause 0 API calls');
    assert.equal(finalSnap.results[m001.routeFingerprint]?.totalDistanceMeters, 3100);
    assert.equal(finalSnap.results[m002.routeFingerprint]?.status, 'BERHASIL_DENGAN_PROKSI');
    assert.equal(finalSnap.results[m002.routeFingerprint]?.observedModeDistanceMeters, 5400 + 39800);
    assert.equal(finalSnap.results[m002.routeFingerprint]?.totalDistanceMeters, 5400 + 39800 + 5400);
  } finally {
    await srv.close();
  }
});

test('TEST E: 380 eligible respondents auto-drain in single BatchJobRunner.run without halting on one failed group, and initial load causes 0 API calls', async () => {
  const lines = ['ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1'];
  for (let i = 0; i < 380; i++) {
    const cluster = i % 20;
    const isFailureRow = cluster === 0;
    const addr = isFailureRow
      ? 'Jl. RuteTidakAdaTest No. 99'
      : `Jl. Kemanggisan Blok ${cluster} No. 1`;
    const mode = cluster % 2 === 0 ? 'Sepeda Motor' : 'Mobil';
    lines.push(`R-${String(i + 1).padStart(3, '0')},${addr},Palmerah,Jakarta Barat,${mode}`);
  }

  let upstreamCallsBeforeRun = 0;
  let running = false;
  const srv = await startMockProxyServer((url, body) => {
    if (!running) upstreamCallsBeforeRun++;
    if (url.includes('places:searchText')) {
      const q = String(body.textQuery || '');
      if (q.includes('RuteTidakAdaTest')) {
        return {
          status: 200,
          body: {
            places: [
              {
                id: 'ChIJNoRouteOrigin',
                displayName: {text: 'No Route Origin'},
                formattedAddress: q,
                location: {latitude: -6.2, longitude: 106.79},
              },
            ],
          },
        };
      }
      return {
        status: 200,
        body: {
          places: [
            {
              id: `ChIJPlace_${q.replace(/[^a-z0-9]/gi, '').slice(0, 14)}`,
              displayName: {text: q},
              formattedAddress: q,
              location: {latitude: -6.185, longitude: 106.785},
            },
          ],
        },
      };
    }
    const originWp = body.origin as {placeId?: string};
    if (originWp?.placeId === 'ChIJNoRouteOrigin') {
      return {status: 200, body: {routes: []}};
    }
    return {
      status: 200,
      body: {
        routes: [{distanceMeters: 4200, duration: '600s', legs: [{distanceMeters: 4200, steps: [{travelMode: String(body.travelMode || 'DRIVE'), distanceMeters: 4200}]}]}],
      },
    };
  });

  try {
    const snapshot = buildSnapshotFromCsv(lines.join('\n'));
    assert.equal(snapshot.settings.autoRunAfterImport, false);
    assert.equal(upstreamCallsBeforeRun, 0, 'Zero silent API calls before explicit BatchJobRunner.run()');

    const progressBefore = computeDashboardProgressSummary(snapshot);
    assert.equal(progressBefore.totalRespondents, 380);
    assert.equal(progressBefore.remainingExecutableRespondents, 380);

    running = true;
    const gateway = new ServerProxyMapsGateway(srv.baseUrl);
    const repo = new InMemoryWorkspaceRepository(snapshot);
    const runner = new BatchJobRunner({resultSourceMode: 'GOOGLE_MAPS_LIVE', baseBackoffMs: 5});
    const out = await runner.run({snapshot, gateway, repository: repo});

    const progressAfter = computeDashboardProgressSummary(out);
    assert.equal(progressAfter.remainingExecutableJobs, 0, 'Entire eligible queue drained in one run');
    assert.equal(progressAfter.completedValidCount, 361);
    assert.equal(progressAfter.reviewRequiredCount, 19);
  } finally {
    await srv.close();
  }
});

test('TEST F: Segment-level persistent cache avoids duplicate physical API requests across re-runs', async () => {
  let routesCallCount = 0;
  const srv = await startMockProxyServer((url) => {
    if (url.includes('places:searchText')) {
      return {
        status: 200,
        body: {
          places: [
            {
              id: 'ChIJSegCacheOrigin01',
              displayName: {text: 'Jl. Daan Mogot No. 5'},
              formattedAddress: 'Jl. Daan Mogot No. 5, Jakarta Barat',
              location: {latitude: -6.165, longitude: 106.78},
            },
          ],
        },
      };
    }
    routesCallCount++;
    return {
      status: 200,
      body: {
        routes: [{distanceMeters: 2800, duration: '400s', legs: [{distanceMeters: 2800, steps: [{travelMode: 'TWO_WHEELER', distanceMeters: 2800}]}]}],
      },
    };
  });

  try {
    const snap1 = buildSnapshotFromCsv(
      'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
        'M-CACHE-01,Jl. Daan Mogot No. 5,Grogol Petamburan,Jakarta Barat,Sepeda Motor\n'
    );
    const row = snap1.rows[0];
    const repo1 = new InMemoryWorkspaceRepository(snap1);
    const gateway = new ServerProxyMapsGateway(srv.baseUrl);
    const runner = new BatchJobRunner({resultSourceMode: 'GOOGLE_MAPS_LIVE', baseBackoffMs: 5});

    const out1 = await runner.run({snapshot: snap1, gateway, repository: repo1});
    assert.equal(routesCallCount, 1);
    assert.ok(Object.keys(out1.segmentCache || {}).length >= 1, 'segmentCache must be populated');

    const snap2: PersistedWorkspaceSnapshot = {
      ...out1,
      results: {},
      jobs: {
        [row.routeGroupId]: {
          ...out1.jobs[row.routeGroupId],
          status: 'READY',
          checkpointStage: 'PENDING',
        },
      },
    };
    const repo2 = new InMemoryWorkspaceRepository(snap2);
    const callsBeforeRerun = routesCallCount;
    const out2 = await runner.run({snapshot: snap2, gateway, repository: repo2});

    assert.equal(routesCallCount, callsBeforeRerun, 'Segment cache hit must issue 0 new Routes API requests');
    const res2 = out2.results[row.routeFingerprint];
    assert.ok(res2);
    assert.equal(res2.totalDistanceMeters, 2800);
    assert.equal(res2.cacheLayerHit, 'SEGMENT_CACHE');
    assert.equal(res2.segments[0].cacheHitSource, 'SEGMENT_CACHE');
  } finally {
    await srv.close();
  }
});

test('TEST G: Partial multimodal persistence retains leg 1 & selected hub when leg 2 fails, and resume skips leg 1 (0 new API calls for leg 1)', async () => {
  let leg1Calls = 0;
  let leg2Calls = 0;
  let leg2ShouldSucceed = false;

  const srv = await startMockProxyServer((url, body) => {
    if (url.includes('places:searchText')) {
      return {
        status: 200,
        body: {
          places: [
            {
              id: 'ChIJPartialOrigin',
              displayName: {text: 'Kabupaten Tangerang'},
              formattedAddress: 'Tigaraksa, Kabupaten Tangerang',
              location: {latitude: -6.2655, longitude: 106.4732},
            },
          ],
        },
      };
    }

    const mode = String(body.travelMode || '');
    const originLoc = (body.origin as {location?: {latLng?: {latitude: number}}})?.location?.latLng;
    if (mode === 'TWO_WHEELER') {
      const isOriginFeederLeg1 = originLoc && Math.abs(originLoc.latitude - -6.2655) < 0.01;
      if (isOriginFeederLeg1) {
        leg1Calls++;
      }
      return {
        status: 200,
        body: {
          routes: [{distanceMeters: 5400, duration: '700s', legs: [{distanceMeters: 5400, steps: [{travelMode: 'TWO_WHEELER', distanceMeters: 5400}]}]}],
        },
      };
    }

    leg2Calls++;
    if (!leg2ShouldSucceed) {
      return {
        status: 200,
        body: {
          routes: [
            {
              distanceMeters: 39800,
              duration: '4000s',
              legs: [
                {
                  distanceMeters: 39800,
                  steps: [
                    {
                      travelMode: 'TRANSIT',
                      distanceMeters: 39800,
                      transitDetails: {
                        stopDetails: {departureStop: {name: 'Stasiun X'}, arrivalStop: {name: 'Stasiun Y'}},
                        transitLine: {agencies: [], name: 'Kereta', vehicle: {type: 'RAIL'}},
                      },
                    },
                  ],
                },
              ],
            },
          ],
        },
      };
    }

    return {
      status: 200,
      body: {
        routes: [
          {
            distanceMeters: 39800,
            duration: '4000s',
            legs: [
              {
                distanceMeters: 39800,
                steps: [
                  {
                    travelMode: 'TRANSIT',
                    distanceMeters: 39800,
                    transitDetails: {
                      stopDetails: {departureStop: {name: 'Stasiun Daru'}, arrivalStop: {name: 'Stasiun Grogol'}},
                      transitLine: {
                        agencies: [{name: 'KAI Commuter'}],
                        name: 'Commuter Line Rangkasbitung',
                        vehicle: {type: 'COMMUTER_TRAIN'},
                      },
                    },
                  },
                ],
              },
            ],
          },
        ],
      },
    };
  });

  try {
    const snap1 = buildSnapshotFromCsv(
      'ID_Master,Lokasi_Asal_Mentah,Kecamatan,Kota,Moda_Detail_Pergi_1\n' +
        'M-PARTIAL-01,,,Kabupaten Tangerang,Sepeda Motor -> KRL Commuter Line\n'
    );
    const row = snap1.rows[0];
    const repo1 = new InMemoryWorkspaceRepository(snap1);
    const gateway = new ServerProxyMapsGateway(srv.baseUrl);
    const runner = new BatchJobRunner({resultSourceMode: 'GOOGLE_MAPS_LIVE', baseBackoffMs: 5});

    const out1 = await runner.run({snapshot: snap1, gateway, repository: repo1});
    const partial = out1.results[row.routeFingerprint];
    assert.ok(partial);
    assert.equal(partial.status, 'PARTIAL_RESULT');
    assert.equal(partial.totalDistanceMeters, null, 'Partial result MUST NOT populate totalDistanceMeters');
    assert.equal(partial.segments[0].status, 'COMPLETED');
    assert.ok((partial.segments[0].distanceMeters || 0) > 0);
    assert.equal(partial.segments[1].status, 'FAILED');
    assert.ok(out1.jobs[row.routeGroupId].completedSegmentIndices.includes(1));

    const leg1CallsBeforeResume = leg1Calls;
    const leg2CallsBeforeResume = leg2Calls;
    leg2ShouldSucceed = true;

    const unlocked = reprocessHeldTransitRoutes(out1);
    assert.equal(unlocked.unlockedGroupCount, 1);

    const repo2 = new InMemoryWorkspaceRepository(unlocked.snapshot);
    const out2 = await runner.run({snapshot: unlocked.snapshot, gateway, repository: repo2});

    assert.equal(leg1Calls, leg1CallsBeforeResume, 'Resume must trigger 0 new API calls for completed leg 1');
    assert.ok(leg2Calls > leg2CallsBeforeResume, 'Leg 2 should execute on resume');

    const finalRes = out2.results[row.routeFingerprint];
    assert.ok(finalRes);
    assert.equal(finalRes.status, 'BERHASIL_DENGAN_PROKSI');
    assert.equal(finalRes.observedModeDistanceMeters, (partial.segments[0].distanceMeters || 0) + 39800);
    assert.equal(
      finalRes.totalDistanceMeters,
      (partial.segments[0].distanceMeters || 0) + 39800 + (finalRes.inferredAccessDistanceMeters || 0)
    );
  } finally {
    await srv.close();
  }
});

test('TEST H: Strict transit service isolation (KRL vs MRT Jakarta vs LRT Jakarta vs LRT Jabodebek vs TransJakarta vs Mikrotrans)', () => {
  const krlStep = {
    travelMode: 'TRANSIT',
    vehicleType: 'COMMUTER_TRAIN',
    agencyName: 'KAI Commuter',
    lineName: 'Commuter Line Bogor',
    departureStop: 'Stasiun Bogor',
    arrivalStop: 'Stasiun Manggarai',
  };
  const mrtStep = {
    travelMode: 'TRANSIT',
    vehicleType: 'SUBWAY',
    agencyName: 'PT MRT Jakarta',
    lineName: 'MRT North-South Line (M)',
    departureStop: 'Stasiun Lebak Bulus Grab',
    arrivalStop: 'Stasiun Dukuh Atas BNI',
  };
  const lrtJktStep = {
    travelMode: 'TRANSIT',
    vehicleType: 'LIGHT_RAIL',
    agencyName: 'PT LRT Jakarta',
    lineName: 'LRT Jakarta S',
    departureStop: 'Stasiun Pegangsaan Dua',
    arrivalStop: 'Stasiun Velodrome',
  };
  const lrtJabodebekStep = {
    travelMode: 'TRANSIT',
    vehicleType: 'LIGHT_RAIL',
    agencyName: 'KAI LRT Jabodebek',
    lineName: 'LRT Jabodebek Cibubur Line',
    departureStop: 'Stasiun Harjamukti',
    arrivalStop: 'Stasiun Dukuh Atas',
  };
  const tjStep = {
    travelMode: 'TRANSIT',
    vehicleType: 'BUS',
    agencyName: 'PT Transportasi Jakarta',
    lineName: 'Koridor 9 Pluit - Pinang Ranti',
    departureStop: 'Halte Grogol 2',
    arrivalStop: 'Halte Semanggi',
  };
  const mikroStep = {
    travelMode: 'TRANSIT',
    vehicleType: 'BUS',
    agencyName: 'PT Transportasi Jakarta',
    lineName: 'JAK-56 Grogol - Srengseng',
    departureStop: 'Grogol',
    arrivalStop: 'Trisakti',
  };

  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'KRL_COMMUTER', observedSteps: [krlStep]}).verified, true);
  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'MRT_JAKARTA', observedSteps: [krlStep]}).verified, false);
  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'LRT_JAKARTA', observedSteps: [krlStep]}).verified, false);

  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'MRT_JAKARTA', observedSteps: [mrtStep]}).verified, true);
  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'KRL_COMMUTER', observedSteps: [mrtStep]}).verified, false);
  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'LRT_JABODEBEK', observedSteps: [mrtStep]}).verified, false);

  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'LRT_JAKARTA', observedSteps: [lrtJktStep]}).verified, true);
  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'LRT_JABODEBEK', observedSteps: [lrtJktStep]}).verified, false);

  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'LRT_JABODEBEK', observedSteps: [lrtJabodebekStep]}).verified, true);
  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'LRT_JAKARTA', observedSteps: [lrtJabodebekStep]}).verified, false);

  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'TRANSJAKARTA', observedSteps: [tjStep]}).verified, true);
  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'MIKROTRANS', observedSteps: [tjStep]}).verified, false);

  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'MIKROTRANS', observedSteps: [mikroStep]}).verified, true);
  assert.equal(verifyTransitServiceEvidence({expectedModeId: 'TRANSJAKARTA', observedSteps: [mikroStep]}).verified, false);
});
