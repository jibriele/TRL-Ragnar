import {SecretManagerServiceClient} from '@google-cloud/secret-manager';
import {
  API_SLOT_IDS,
  type ApiSlotId,
  type SecretManagerHealthView,
} from '../domain/types.ts';

export interface PersistedSlotMetaItem {
  alias: string;
  projectLabel: string;
  priority: number;
  updatedAt: string | null;
}

export interface PersistedSlotRegistryMeta {
  version: 1;
  activeSlotId: ApiSlotId;
  visibleSlotIds: ApiSlotId[];
  safeFailoverEnabled: boolean;
  slots: Partial<Record<ApiSlotId, PersistedSlotMetaItem>>;
  updatedAt: string;
}

export interface SecretStoreProvider {
  getSecretIdForSlot(slotId: ApiSlotId): string;
  checkAvailability(): Promise<SecretManagerHealthView>;
  saveSlotKey(
    slotId: ApiSlotId,
    apiKey: string
  ): Promise<{secretResourceName: string; versionName: string}>;
  readSlotKey(slotId: ApiSlotId): Promise<string | null>;
  deleteSlotKey(slotId: ApiSlotId): Promise<void>;
  loadAllSlotKeys(): Promise<Partial<Record<ApiSlotId, string>>>;
  saveRegistryMetadata(meta: PersistedSlotRegistryMeta): Promise<void>;
  loadRegistryMetadata(): Promise<PersistedSlotRegistryMeta | null>;
}

export class SecretManagerUnavailableError extends Error {
  public readonly code = 'SECRET_MANAGER_NOT_CONFIGURED' as const;
  public readonly health: SecretManagerHealthView;

  constructor(message: string, health: SecretManagerHealthView) {
    super(message);
    this.name = 'SecretManagerUnavailableError';
    this.health = health;
  }
}

export const SECRET_MANAGER_SETUP_STEPS: string[] = [
  'Aktifkan Secret Manager API di Google Cloud Console (secretmanager.googleapis.com).',
  'Setel environment variable server GCP_SECRET_MANAGER_PROJECT_ID dengan ID Google Cloud Project Anda.',
  'Berikan peran IAM "Secret Manager Admin" (roles/secretmanager.admin) pada Service Account backend (Cloud Run ADC atau setel GCP_SERVICE_ACCOUNT_JSON / GOOGLE_APPLICATION_CREDENTIALS).',
  'Restart backend lalu klik "Cek Secret Manager" pada menu API MANAGER. Sistem tidak pernah menyimpan API Key secara tidak aman ke localStorage, IndexedDB, atau file lokal.',
];

function sanitizePrefix(raw: string | undefined): string {
  const cleaned = (raw || 'trisakti-route-lab')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 40);
  return cleaned || 'trisakti-route-lab';
}

function getGrpcErrorCode(err: unknown): number | null {
  if (!err || typeof err !== 'object') return null;
  const code = (err as {code?: unknown}).code;
  return typeof code === 'number' ? code : null;
}

function scrubSecretManagerError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err || 'Unknown Secret Manager error');
  return raw
    .replace(/AIza[0-9A-Za-z\-_]{16,}/g, '[REDACTED_API_KEY]')
    .replace(/-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    .replace(/"private_key"\s*:\s*"[^"]*"/g, '"private_key":"[REDACTED]"');
}

export interface GoogleSecretManagerStoreOptions {
  env?: Record<string, string | undefined>;
}

/**
 * Production Google Secret Manager storage backend for the 10-slot API Manager.
 *
 * Strict security guarantees:
 * - Stores API keys ONLY in Google Secret Manager (never local files, browser storage, or Excel).
 * - Refuses to save keys if Secret Manager is unconfigured or unreachable (no silent insecure fallback).
 * - Also stores non-secret slot registry metadata (slot names, priorities, active slot) in Secret Manager
 *   so settings persist across refresh, backend restart, and AI Studio account switches.
 */
export class GoogleSecretManagerStore implements SecretStoreProvider {
  private readonly envSource: Record<string, string | undefined>;
  private readonly projectId: string | null;
  private readonly secretPrefix: string;
  private readonly authMode: SecretManagerHealthView['authMode'];
  private client: SecretManagerServiceClient | null = null;
  private clientInitError: string | null = null;

  constructor(options: GoogleSecretManagerStoreOptions = {}) {
    this.envSource = options.env ?? process.env;
    const explicitProject =
      (this.envSource.GCP_SECRET_MANAGER_PROJECT_ID || '').trim() ||
      (this.envSource.GOOGLE_CLOUD_PROJECT || '').trim() ||
      (this.envSource.GCLOUD_PROJECT || '').trim();
    this.projectId = explicitProject || null;
    this.secretPrefix = sanitizePrefix(this.envSource.GCP_SECRET_MANAGER_PREFIX);

    const saJsonRaw = (this.envSource.GCP_SERVICE_ACCOUNT_JSON || '').trim();
    if (!this.projectId) {
      this.authMode = 'UNCONFIGURED';
    } else if (saJsonRaw) {
      this.authMode = 'SERVICE_ACCOUNT_JSON';
    } else {
      this.authMode = 'ADC_METADATA';
    }
  }

  public getSecretIdForSlot(slotId: ApiSlotId): string {
    const suffix = slotId.toLowerCase().replace('_', '-'); // slot-01 .. slot-10
    return `${this.secretPrefix}-maps-key-${suffix}`;
  }

  private getRegistrySecretId(): string {
    return `${this.secretPrefix}-slot-registry-meta`;
  }

  private getOrCreateClient(): SecretManagerServiceClient | null {
    if (!this.projectId) return null;
    if (this.client) return this.client;
    if (this.clientInitError) return null;

    try {
      const saJsonRaw = (this.envSource.GCP_SERVICE_ACCOUNT_JSON || '').trim();
      if (saJsonRaw) {
        const parsed = JSON.parse(saJsonRaw) as {
          client_email?: string;
          private_key?: string;
          project_id?: string;
        };
        if (!parsed.client_email || !parsed.private_key) {
          this.clientInitError =
            'GCP_SERVICE_ACCOUNT_JSON tidak valid (harus memuat client_email dan private_key).';
          return null;
        }
        this.client = new SecretManagerServiceClient({
          projectId: this.projectId,
          credentials: {
            client_email: parsed.client_email,
            private_key: parsed.private_key,
          },
        });
      } else {
        this.client = new SecretManagerServiceClient({
          projectId: this.projectId,
        });
      }
      return this.client;
    } catch (err) {
      this.clientInitError = scrubSecretManagerError(err);
      return null;
    }
  }

  public async checkAvailability(): Promise<SecretManagerHealthView> {
    const checkedAt = new Date().toISOString();

    if (!this.projectId) {
      return {
        configured: false,
        ready: false,
        providerName: 'Google Secret Manager',
        projectId: null,
        secretPrefix: this.secretPrefix,
        authMode: 'UNCONFIGURED',
        message:
          'Google Secret Manager belum dikonfigurasi (GCP_SECRET_MANAGER_PROJECT_ID kosong). Penyimpanan API Key manual dinonaktifkan secara aman sampai Secret Manager aktif.',
        setupSteps: SECRET_MANAGER_SETUP_STEPS,
        checkedAt,
      };
    }

    const client = this.getOrCreateClient();
    if (!client) {
      return {
        configured: true,
        ready: false,
        providerName: 'Google Secret Manager',
        projectId: this.projectId,
        secretPrefix: this.secretPrefix,
        authMode: this.authMode,
        message: `Gagal menginisialisasi klien Google Secret Manager: ${this.clientInitError || 'Kredensial tidak valid.'}`,
        setupSteps: SECRET_MANAGER_SETUP_STEPS,
        checkedAt,
      };
    }

    try {
      // Lightweight real connectivity & permission check (list max 1 secret in target project)
      await client.listSecrets({
        parent: `projects/${this.projectId}`,
        pageSize: 1,
      });
      return {
        configured: true,
        ready: true,
        providerName: 'Google Secret Manager',
        projectId: this.projectId,
        secretPrefix: this.secretPrefix,
        authMode: this.authMode,
        message: `Google Secret Manager aktif pada project "${this.projectId}". API Key disimpan aman di Secret Manager dan bertahan setelah refresh maupun restart server.`,
        setupSteps: [],
        checkedAt,
      };
    } catch (err) {
      const code = getGrpcErrorCode(err);
      const cleanErr = scrubSecretManagerError(err);
      const hint =
        code === 7
          ? 'Izin IAM ditolak (PERMISSION_DENIED). Pastikan Service Account memiliki peran roles/secretmanager.admin.'
          : code === 16
            ? 'Autentikasi GCP gagal (UNAUTHENTICATED). Periksa GCP_SERVICE_ACCOUNT_JSON atau Application Default Credentials.'
            : `Tidak dapat menjangkau Google Secret Manager (${cleanErr}).`;

      return {
        configured: true,
        ready: false,
        providerName: 'Google Secret Manager',
        projectId: this.projectId,
        secretPrefix: this.secretPrefix,
        authMode: this.authMode,
        message: hint,
        setupSteps: SECRET_MANAGER_SETUP_STEPS,
        checkedAt,
      };
    }
  }

  private async upsertSecretPayload(
    secretId: string,
    payloadUtf8: string
  ): Promise<{secretResourceName: string; versionName: string}> {
    const health = await this.checkAvailability();
    if (!health.ready || !this.projectId) {
      throw new SecretManagerUnavailableError(health.message, health);
    }

    const client = this.getOrCreateClient();
    if (!client) {
      throw new SecretManagerUnavailableError(health.message, health);
    }

    const parent = `projects/${this.projectId}`;
    const secretName = `${parent}/secrets/${secretId}`;

    // 1. Ensure secret container exists
    try {
      await client.getSecret({name: secretName});
    } catch (err) {
      const code = getGrpcErrorCode(err);
      if (code === 5) {
        // NOT_FOUND -> create secret with automatic replication
        await client.createSecret({
          parent,
          secretId,
          secret: {
            replication: {automatic: {}},
            labels: {
              app: 'trisakti-route-lab',
              managed_by: 'api-manager',
            },
          },
        });
      } else {
        throw new SecretManagerUnavailableError(
          `Gagal mengakses Google Secret Manager: ${scrubSecretManagerError(err)}`,
          health
        );
      }
    }

    // 2. Add new secret version
    const [version] = await client.addSecretVersion({
      parent: secretName,
      payload: {
        data: Buffer.from(payloadUtf8, 'utf8'),
      },
    });
    const newVersionName = version.name || `${secretName}/versions/latest`;

    // 3. Best-effort disable older enabled versions to keep only latest active
    try {
      const [versions] = await client.listSecretVersions({
        parent: secretName,
        filter: 'state:ENABLED',
      });
      for (const v of versions) {
        if (v.name && v.name !== newVersionName) {
          await client.disableSecretVersion({name: v.name}).catch(() => {});
        }
      }
    } catch {
      // Non-fatal cleanup error
    }

    return {
      secretResourceName: secretName,
      versionName: newVersionName,
    };
  }

  private async accessLatestSecretPayload(secretId: string): Promise<string | null> {
    if (!this.projectId) return null;
    const client = this.getOrCreateClient();
    if (!client) return null;

    const versionName = `projects/${this.projectId}/secrets/${secretId}/versions/latest`;
    try {
      const [response] = await client.accessSecretVersion({name: versionName});
      const raw = response.payload?.data;
      if (!raw) return null;
      return Buffer.isBuffer(raw) ? raw.toString('utf8').trim() : Buffer.from(raw).toString('utf8').trim();
    } catch (err) {
      const code = getGrpcErrorCode(err);
      // 5 = NOT_FOUND, 9 = FAILED_PRECONDITION (e.g. disabled/destroyed version)
      if (code === 5 || code === 9) return null;
      throw err;
    }
  }

  public async saveSlotKey(
    slotId: ApiSlotId,
    apiKey: string
  ): Promise<{secretResourceName: string; versionName: string}> {
    const cleanKey = apiKey.trim();
    if (!cleanKey) {
      throw new Error('API Key tidak boleh kosong.');
    }
    return this.upsertSecretPayload(this.getSecretIdForSlot(slotId), cleanKey);
  }

  public async readSlotKey(slotId: ApiSlotId): Promise<string | null> {
    return this.accessLatestSecretPayload(this.getSecretIdForSlot(slotId));
  }

  public async deleteSlotKey(slotId: ApiSlotId): Promise<void> {
    const health = await this.checkAvailability();
    if (!health.ready || !this.projectId) {
      throw new SecretManagerUnavailableError(health.message, health);
    }
    const client = this.getOrCreateClient();
    if (!client) {
      throw new SecretManagerUnavailableError(health.message, health);
    }
    const secretName = `projects/${this.projectId}/secrets/${this.getSecretIdForSlot(slotId)}`;
    try {
      await client.deleteSecret({name: secretName});
    } catch (err) {
      const code = getGrpcErrorCode(err);
      if (code === 5) return; // Already deleted / does not exist
      throw new Error(`Gagal menghapus secret dari Google Secret Manager: ${scrubSecretManagerError(err)}`);
    }
  }

  public async loadAllSlotKeys(): Promise<Partial<Record<ApiSlotId, string>>> {
    const out: Partial<Record<ApiSlotId, string>> = {};
    const health = await this.checkAvailability();
    if (!health.ready) return out;

    await Promise.all(
      API_SLOT_IDS.map(async (slotId) => {
        try {
          const val = await this.readSlotKey(slotId);
          if (val) out[slotId] = val;
        } catch {
          // Skip unreadable individual secret without crashing server boot
        }
      })
    );
    return out;
  }

  public async saveRegistryMetadata(meta: PersistedSlotRegistryMeta): Promise<void> {
    await this.upsertSecretPayload(this.getRegistrySecretId(), JSON.stringify(meta));
  }

  public async loadRegistryMetadata(): Promise<PersistedSlotRegistryMeta | null> {
    const health = await this.checkAvailability();
    if (!health.ready) return null;
    try {
      const raw = await this.accessLatestSecretPayload(this.getRegistrySecretId());
      if (!raw) return null;
      const parsed = JSON.parse(raw) as PersistedSlotRegistryMeta;
      if (parsed && parsed.version === 1) return parsed;
      return null;
    } catch {
      return null;
    }
  }
}

/**
 * Deterministic in-process test double for automated unit/integration tests ONLY.
 * Simulates a persistent Google Secret Manager vault across BackendSlotManager restarts.
 * NEVER used as a fallback in production/dev server!
 */
export class InMemoryTestSecretStore implements SecretStoreProvider {
  public readonly projectId: string;
  public readonly secretPrefix: string;
  public isReady: boolean;
  private readonly secrets = new Map<string, string>();
  private metadataJson: string | null = null;

  constructor(options: {projectId?: string; secretPrefix?: string; ready?: boolean} = {}) {
    this.projectId = options.projectId ?? 'test-gcp-secret-project';
    this.secretPrefix = sanitizePrefix(options.secretPrefix);
    this.isReady = options.ready ?? true;
  }

  public getSecretIdForSlot(slotId: ApiSlotId): string {
    return `${this.secretPrefix}-maps-key-${slotId.toLowerCase().replace('_', '-')}`;
  }

  public async checkAvailability(): Promise<SecretManagerHealthView> {
    const checkedAt = new Date().toISOString();
    if (!this.isReady) {
      return {
        configured: false,
        ready: false,
        providerName: 'Google Secret Manager',
        projectId: null,
        secretPrefix: this.secretPrefix,
        authMode: 'UNCONFIGURED',
        message:
          'Google Secret Manager belum dikonfigurasi. Penyimpanan key ditolak secara aman.',
        setupSteps: SECRET_MANAGER_SETUP_STEPS,
        checkedAt,
      };
    }
    return {
      configured: true,
      ready: true,
      providerName: 'Google Secret Manager',
      projectId: this.projectId,
      secretPrefix: this.secretPrefix,
      authMode: 'CUSTOM_TEST_STORE',
      message: `Google Secret Manager aktif pada project "${this.projectId}".`,
      setupSteps: [],
      checkedAt,
    };
  }

  public async saveSlotKey(
    slotId: ApiSlotId,
    apiKey: string
  ): Promise<{secretResourceName: string; versionName: string}> {
    const health = await this.checkAvailability();
    if (!health.ready) {
      throw new SecretManagerUnavailableError(health.message, health);
    }
    const secretId = this.getSecretIdForSlot(slotId);
    this.secrets.set(secretId, apiKey.trim());
    return {
      secretResourceName: `projects/${this.projectId}/secrets/${secretId}`,
      versionName: `projects/${this.projectId}/secrets/${secretId}/versions/1`,
    };
  }

  public async readSlotKey(slotId: ApiSlotId): Promise<string | null> {
    const health = await this.checkAvailability();
    if (!health.ready) return null;
    return this.secrets.get(this.getSecretIdForSlot(slotId)) ?? null;
  }

  public async deleteSlotKey(slotId: ApiSlotId): Promise<void> {
    const health = await this.checkAvailability();
    if (!health.ready) {
      throw new SecretManagerUnavailableError(health.message, health);
    }
    this.secrets.delete(this.getSecretIdForSlot(slotId));
  }

  public async loadAllSlotKeys(): Promise<Partial<Record<ApiSlotId, string>>> {
    const health = await this.checkAvailability();
    if (!health.ready) return {};
    const out: Partial<Record<ApiSlotId, string>> = {};
    for (const slotId of API_SLOT_IDS) {
      const val = this.secrets.get(this.getSecretIdForSlot(slotId));
      if (val) out[slotId] = val;
    }
    return out;
  }

  public async saveRegistryMetadata(meta: PersistedSlotRegistryMeta): Promise<void> {
    const health = await this.checkAvailability();
    if (!health.ready) {
      throw new SecretManagerUnavailableError(health.message, health);
    }
    this.metadataJson = JSON.stringify(meta);
  }

  public async loadRegistryMetadata(): Promise<PersistedSlotRegistryMeta | null> {
    const health = await this.checkAvailability();
    if (!health.ready || !this.metadataJson) return null;
    return JSON.parse(this.metadataJson) as PersistedSlotRegistryMeta;
  }
}
