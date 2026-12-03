import type {
  AuditEventRecord,
  CanonicalPlace,
  NonSecretAppSettings,
  PersistedWorkspaceSnapshot,
  PhysicalApiLogRecord,
  RouteGroupResult,
  RouteJobRecord,
  SegmentCacheEntry,
  WorkspaceCheckpoint,
} from '../domain/types';
import {DEFAULT_TRISAKTI_DESTINATION} from '../provider/googleMapsGateway';
import {DEFAULT_DEPARTURE_PROFILES, DEFAULT_ROUTE_OBJECTIVE_POLICY} from '../routing/routePolicy';
import {
  getServiceCategoryForMode,
  hydrateModePlanIfLegacy,
} from '../intelligence/modeParser';

export const WORKSPACE_SCHEMA_VERSION = 3;
const IDB_NAME = 'trisakti_route_lab_fresh_v3';
const IDB_STORE = 'workspace_kv';
const SNAPSHOT_KEY = 'active_workspace_snapshot';

export interface SaveResult {
  ok: boolean;
  quotaExceeded: boolean;
  warning: string | null;
}

export function createDefaultSettings(): NonSecretAppSettings {
  return {
    destination: {...DEFAULT_TRISAKTI_DESTINATION},
    departureProfile: {...DEFAULT_DEPARTURE_PROFILES.UNSPECIFIED_PROVIDER_DEFAULT},
    maxConcurrency: 2,
    exportAnonymizedCopy: false,
    autoRunAfterImport: false,
    activeSlotId: 'SLOT_01',
    providerProjectScopeLabel: 'Slot 01 — Project Utama',
    providerConnectionVersion: 1,
    policy: {...DEFAULT_ROUTE_OBJECTIVE_POLICY},
  };
}

export function createEmptyWorkspaceSnapshot(
  settings?: NonSecretAppSettings
): PersistedWorkspaceSnapshot {
  return {
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    metadata: null,
    rows: [],
    routeGroups: [],
    jobs: {},
    results: {},
    placeResolutions: {},
    segmentCache: {},
    historicalReferences: {},
    checkpoint: null,
    auditEvents: [],
    physicalApiLogs: [],
    slotSwitchLogs: [],
    legacyImportReports: [],
    settings: settings ?? createDefaultSettings(),
  };
}

/**
 * Seamlessly upgrades legacy persisted snapshots (from IndexedDB before the
 * Access/Main/Transfer/Egress classification upgrade) while keeping all saved
 * route distances, jobs, caches, and checkpoints intact.
 */
export function migrateWorkspaceSnapshot(
  snapshot: PersistedWorkspaceSnapshot
): PersistedWorkspaceSnapshot {
  const rows = Array.isArray(snapshot.rows)
    ? snapshot.rows.map((row) => {
        const hydrated = hydrateModePlanIfLegacy(row.modePlan);
        return hydrated === row.modePlan ? row : {...row, modePlan: hydrated};
      })
    : [];

  const routeGroups = Array.isArray(snapshot.routeGroups)
    ? snapshot.routeGroups.map((group) => {
        const hydrated = hydrateModePlanIfLegacy(group.modePlan);
        return hydrated === group.modePlan ? group : {...group, modePlan: hydrated};
      })
    : [];

  const groupByFp = new Map(routeGroups.map((g) => [g.routeFingerprint, g]));
  const results: Record<string, RouteGroupResult> = {};
  for (const [fp, res] of Object.entries(snapshot.results || {})) {
    if (!res || !Array.isArray(res.segments)) {
      results[fp] = res;
      continue;
    }
    const planSegments = groupByFp.get(fp)?.modePlan.segments || [];
    const needsSegHydration = res.segments.some(
      (s) => !s.segmentRole || !s.serviceCategory
    );
    if (!needsSegHydration) {
      results[fp] = res;
    } else {
      results[fp] = {
        ...res,
        segments: res.segments.map((seg) => {
          const matched = planSegments.find((ps) => ps.segmentIndex === seg.segmentIndex);
          return {
            ...seg,
            segmentRole: seg.segmentRole ?? matched?.segmentRole ?? 'MAIN_MODE',
            serviceCategory:
              seg.serviceCategory ??
              matched?.serviceCategory ??
              getServiceCategoryForMode(seg.canonicalModeId),
          };
        }),
      };
    }
  }

  return {
    ...createEmptyWorkspaceSnapshot(),
    ...snapshot,
    rows,
    routeGroups,
    results,
    segmentCache:
      snapshot.segmentCache && typeof snapshot.segmentCache === 'object'
        ? {...snapshot.segmentCache}
        : {},
    physicalApiLogs: Array.isArray(snapshot.physicalApiLogs) ? snapshot.physicalApiLogs : [],
    slotSwitchLogs: Array.isArray(snapshot.slotSwitchLogs) ? snapshot.slotSwitchLogs : [],
    settings: {
      ...createDefaultSettings(),
      ...(snapshot.settings || {}),
    },
  };
}

const SECRET_KEY_NAMES = new Set([
  'apikey',
  'api_key',
  'googlemapsapikey',
  'google_maps_api_key',
  'secret',
  'clientsecret',
  'client_secret',
  'password',
  'accesstoken',
  'access_token',
]);

/**
 * Recursively asserts that no raw API key or secret field is ever persisted into IndexedDB.
 */
export function assertNoSecretsInPayload(value: unknown, path = 'root'): void {
  if (value === null || value === undefined) return;
  if (typeof value === 'string') {
    if (/AIza[0-9A-Za-z\-_]{20,}/.test(value)) {
      throw new Error(`Security violation: raw Google API key detected at ${path}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoSecretsInPayload(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_NAMES.has(k.toLowerCase())) {
        throw new Error(`Security violation: forbidden secret field "${k}" at ${path}`);
      }
      assertNoSecretsInPayload(v, `${path}.${k}`);
    }
  }
}

export interface WorkspaceRepository {
  loadWorkspaceSnapshot(): Promise<PersistedWorkspaceSnapshot>;
  saveWorkspaceSnapshot(snapshot: PersistedWorkspaceSnapshot): Promise<SaveResult>;
  saveJobAndResult(params: {
    snapshot: PersistedWorkspaceSnapshot;
    job: RouteJobRecord;
    result?: RouteGroupResult;
    place?: {fingerprint: string; place: CanonicalPlace};
    segmentCacheEntries?: SegmentCacheEntry[];
    checkpoint?: WorkspaceCheckpoint;
    auditEvent?: AuditEventRecord;
    physicalApiLogs?: PhysicalApiLogRecord[];
  }): Promise<SaveResult>;
  clearWorkspace(): Promise<void>;
}

/**
 * In-memory repository implementation for Node.js tests or environments without IndexedDB.
 */
export class InMemoryWorkspaceRepository implements WorkspaceRepository {
  private snapshot: PersistedWorkspaceSnapshot;
  public simulateQuotaExceeded = false;

  constructor(initial?: PersistedWorkspaceSnapshot) {
    this.snapshot = initial ? structuredClone(initial) : createEmptyWorkspaceSnapshot();
  }

  async loadWorkspaceSnapshot(): Promise<PersistedWorkspaceSnapshot> {
    return migrateWorkspaceSnapshot(structuredClone(this.snapshot));
  }

  async saveWorkspaceSnapshot(snapshot: PersistedWorkspaceSnapshot): Promise<SaveResult> {
    assertNoSecretsInPayload(snapshot);
    if (this.simulateQuotaExceeded) {
      return {
        ok: false,
        quotaExceeded: true,
        warning:
          'Penyimpanan browser penuh (QuotaExceededError). Hasil sebelumnya tetap aman; unduh Master Hasil (.xlsx) sekarang sebelum melanjutkan.',
      };
    }
    this.snapshot = structuredClone(snapshot);
    return {ok: true, quotaExceeded: false, warning: null};
  }

  async saveJobAndResult(params: {
    snapshot: PersistedWorkspaceSnapshot;
    job: RouteJobRecord;
    result?: RouteGroupResult;
    place?: {fingerprint: string; place: CanonicalPlace};
    segmentCacheEntries?: SegmentCacheEntry[];
    checkpoint?: WorkspaceCheckpoint;
    auditEvent?: AuditEventRecord;
    physicalApiLogs?: PhysicalApiLogRecord[];
  }): Promise<SaveResult> {
    const next = params.snapshot;
    next.jobs[params.job.routeGroupId] = params.job;
    if (params.result) {
      next.results[params.result.routeFingerprint] = params.result;
    }
    if (params.place) {
      next.placeResolutions[params.place.fingerprint] = params.place.place;
    }
    if (params.segmentCacheEntries && params.segmentCacheEntries.length > 0) {
      next.segmentCache = next.segmentCache || {};
      for (const entry of params.segmentCacheEntries) {
        if (entry && entry.segment.source !== 'DRY_RUN_MOCK' && entry.segment.distanceMeters && entry.segment.distanceMeters > 0) {
          next.segmentCache[entry.segmentFingerprint] = entry;
        }
      }
    }
    if (params.checkpoint) {
      next.checkpoint = params.checkpoint;
    }
    if (params.auditEvent) {
      next.auditEvents = [...next.auditEvents.slice(-499), params.auditEvent];
    }
    if (params.physicalApiLogs && params.physicalApiLogs.length > 0) {
      next.physicalApiLogs = [...(next.physicalApiLogs || []).slice(-1499), ...params.physicalApiLogs];
    }
    return this.saveWorkspaceSnapshot(next);
  }

  async clearWorkspace(): Promise<void> {
    this.snapshot = createEmptyWorkspaceSnapshot(this.snapshot.settings);
  }
}

/**
 * Browser IndexedDB repository with safe QuotaExceededError handling and
 * strict non-secret validation. Automatically falls back to InMemory when
 * `indexedDB` is unavailable.
 */
export class IndexedDbWorkspaceRepository implements WorkspaceRepository {
  private readonly fallback = new InMemoryWorkspaceRepository();
  private dbPromise: Promise<IDBDatabase | null> | null = null;

  private openDb(): Promise<IDBDatabase | null> {
    if (typeof indexedDB === 'undefined') {
      return Promise.resolve(null);
    }
    if (!this.dbPromise) {
      this.dbPromise = new Promise<IDBDatabase | null>((resolve) => {
        try {
          const req = indexedDB.open(IDB_NAME, 1);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(IDB_STORE)) {
              db.createObjectStore(IDB_STORE);
            }
          };
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => resolve(null);
        } catch {
          resolve(null);
        }
      });
    }
    return this.dbPromise;
  }

  async loadWorkspaceSnapshot(): Promise<PersistedWorkspaceSnapshot> {
    const db = await this.openDb();
    if (!db) {
      return this.fallback.loadWorkspaceSnapshot();
    }
    return new Promise<PersistedWorkspaceSnapshot>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const store = tx.objectStore(IDB_STORE);
        const req = store.get(SNAPSHOT_KEY);
        req.onsuccess = () => {
          const val = req.result as PersistedWorkspaceSnapshot | undefined;
          if (val && val.schemaVersion === WORKSPACE_SCHEMA_VERSION) {
            resolve(migrateWorkspaceSnapshot(val));
          } else {
            resolve(createEmptyWorkspaceSnapshot());
          }
        };
        req.onerror = () => resolve(createEmptyWorkspaceSnapshot());
      } catch {
        resolve(createEmptyWorkspaceSnapshot());
      }
    });
  }

  async saveWorkspaceSnapshot(snapshot: PersistedWorkspaceSnapshot): Promise<SaveResult> {
    assertNoSecretsInPayload(snapshot);
    const db = await this.openDb();
    if (!db) {
      return this.fallback.saveWorkspaceSnapshot(snapshot);
    }

    return new Promise<SaveResult>((resolve) => {
      try {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        const store = tx.objectStore(IDB_STORE);
        store.put(snapshot, SNAPSHOT_KEY);
        tx.oncomplete = () => resolve({ok: true, quotaExceeded: false, warning: null});
        tx.onerror = () => {
          const errName = tx.error?.name || '';
          const isQuota =
            errName === 'QuotaExceededError' ||
            String(tx.error?.message || '').toLowerCase().includes('quota');
          resolve({
            ok: false,
            quotaExceeded: isQuota,
            warning: isQuota
              ? 'Penyimpanan lokal browser penuh (QuotaExceededError). Hasil sebelumnya tetap aman — segera unduh Master Hasil (.xlsx).'
              : `Gagal menyimpan ke IndexedDB (${errName || 'UnknownError'}).`,
          });
        };
      } catch (err) {
        const errName = err instanceof Error ? err.name : '';
        const isQuota = errName === 'QuotaExceededError';
        resolve({
          ok: false,
          quotaExceeded: isQuota,
          warning: isQuota
            ? 'Penyimpanan lokal browser penuh (QuotaExceededError). Hasil sebelumnya tetap aman — segera unduh Master Hasil (.xlsx).'
            : 'Gagal menyimpan snapshot workspace ke IndexedDB.',
        });
      }
    });
  }

  async saveJobAndResult(params: {
    snapshot: PersistedWorkspaceSnapshot;
    job: RouteJobRecord;
    result?: RouteGroupResult;
    place?: {fingerprint: string; place: CanonicalPlace};
    segmentCacheEntries?: SegmentCacheEntry[];
    checkpoint?: WorkspaceCheckpoint;
    auditEvent?: AuditEventRecord;
    physicalApiLogs?: PhysicalApiLogRecord[];
  }): Promise<SaveResult> {
    const next = params.snapshot;
    next.jobs[params.job.routeGroupId] = params.job;
    if (params.result) {
      next.results[params.result.routeFingerprint] = params.result;
    }
    if (params.place) {
      next.placeResolutions[params.place.fingerprint] = params.place.place;
    }
    if (params.segmentCacheEntries && params.segmentCacheEntries.length > 0) {
      next.segmentCache = next.segmentCache || {};
      for (const entry of params.segmentCacheEntries) {
        if (entry && entry.segment.source !== 'DRY_RUN_MOCK' && entry.segment.distanceMeters && entry.segment.distanceMeters > 0) {
          next.segmentCache[entry.segmentFingerprint] = entry;
        }
      }
    }
    if (params.checkpoint) {
      next.checkpoint = params.checkpoint;
    }
    if (params.auditEvent) {
      next.auditEvents = [...next.auditEvents.slice(-499), params.auditEvent];
    }
    if (params.physicalApiLogs && params.physicalApiLogs.length > 0) {
      next.physicalApiLogs = [...(next.physicalApiLogs || []).slice(-1499), ...params.physicalApiLogs];
    }
    return this.saveWorkspaceSnapshot(next);
  }

  async clearWorkspace(): Promise<void> {
    const current = await this.loadWorkspaceSnapshot();
    const fresh = createEmptyWorkspaceSnapshot(current.settings);
    await this.saveWorkspaceSnapshot(fresh);
  }
}

export const defaultWorkspaceRepository = new IndexedDbWorkspaceRepository();
