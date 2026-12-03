import {
  API_SLOT_IDS,
  type ApiConnectionStatus,
  type ApiServiceProbeResult,
  type ApiSlotId,
  type ApiSlotKeySource,
  type ApiSlotPublicView,
  type ApiSlotStatus,
  type ApiSlotsSummaryResponse,
  type PhysicalApiLogRecord,
  type ProviderErrorCategory,
  type SecretManagerHealthView,
  type SlotSwitchAuditRecord,
} from '../domain/types.ts';
import {
  GoogleSecretManagerStore,
  SECRET_MANAGER_SETUP_STEPS,
  SecretManagerUnavailableError,
  type PersistedSlotRegistryMeta,
  type SecretStoreProvider,
} from './secretManagerStore.ts';

export {SecretManagerUnavailableError};

export interface InternalSlotState {
  slotId: ApiSlotId;
  slotNumber: number;
  alias: string;
  projectLabel: string;
  envVarName: string;
  fallbackEnvVarName: string | null;
  priority: number;
  updatedAt: string | null;
  lastTestedAt: string | null;
  placesProbe: ApiServiceProbeResult;
  routesProbe: ApiServiceProbeResult;
  lastErrorCategory: ProviderErrorCategory | null;
  lastErrorMessage: string | null;
  physicalPlacesRequests: number;
  physicalRoutesRequests: number;
  physicalMatrixRequests: number;
  failedRequests: number;
  retriedRequests: number;
}

export function scrubServerSecretText(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/AIza[0-9A-Za-z\-_]{16,}/g, '[REDACTED_API_KEY]')
    .replace(/([?&](?:key|api_key|apikey|token)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/(X-Goog-Api-Key["']?\s*[:=]\s*["']?)[^\s"',}]+/gi, '$1[REDACTED]')
    .replace(/\b(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED]');
}

export function maskApiKeyLast4(rawKey: string | undefined | null): string | null {
  const clean = (rawKey || '').trim();
  if (!clean) return null;
  if (clean.length <= 4) return '••••••••';
  return `••••••••${clean.slice(-4)}`;
}

/**
 * Classifies Google Maps Platform HTTP / JSON error responses into the 10 mandatory
 * granular categories (MASTER COMMAND §2).
 * NEVER confuses API_NOT_ENABLED or BILLING_DISABLED with QUOTA_EXCEEDED!
 */
export function classifyGoogleMapsHttpError(params: {
  httpStatus?: number;
  statusCode?: string;
  message?: string;
  service?: 'PLACES_API_NEW' | 'ROUTES_API_V2' | 'ROUTE_MATRIX_V2';
}): {
  category: ProviderErrorCategory;
  slotStatus: ApiSlotStatus;
  retryable: boolean;
  pauseQueueImmediately: boolean;
  allowFailoverRotation: boolean;
  userGuidance: string;
} {
  const httpStatus = params.httpStatus;
  const raw = `${params.statusCode || ''} ${params.message || ''}`.toLowerCase();
  const isPlacesService =
    params.service === 'PLACES_API_NEW' || raw.includes('places api') || raw.includes('places.googleapis.com');
  const isRoutesService =
    params.service === 'ROUTES_API_V2' ||
    params.service === 'ROUTE_MATRIX_V2' ||
    raw.includes('routes api') ||
    raw.includes('routes.googleapis.com');

  // 1. Billing disabled (MUST be distinguished from QUOTA_EXCEEDED!)
  if (
    raw.includes('billing') ||
    raw.includes('billing_not_enabled') ||
    raw.includes('enable billing') ||
    raw.includes('billing account')
  ) {
    return {
      category: 'BILLING_DISABLED',
      slotStatus: 'BILLING_BERMASALAH',
      retryable: false,
      pauseQueueImmediately: true,
      allowFailoverRotation: false,
      userGuidance:
        'Billing belum aktif atau bermasalah pada Google Cloud Project ini. Aktifkan Billing di Google Cloud Console — sistem TIDAK melakukan rotasi key untuk mengakali billing.',
    };
  }

  // 2. API not enabled on project (distinguishes Places API vs Routes API explicitly!)
  if (
    raw.includes('api has not been used') ||
    raw.includes('not been used in project') ||
    raw.includes('api is not enabled') ||
    raw.includes('service_disabled') ||
    raw.includes('accessnotconfigured') ||
    raw.includes('enable it by visiting')
  ) {
    const apiName = isPlacesService && !isRoutesService
      ? 'Places API (New)'
      : isRoutesService && !isPlacesService
        ? 'Routes API v2'
        : 'Places API (New) atau Routes API v2';
    return {
      category: 'API_NOT_ENABLED',
      slotStatus: 'API_BELUM_AKTIF',
      retryable: false,
      pauseQueueImmediately: true,
      allowFailoverRotation: true,
      userGuidance:
        `${apiName} belum diaktifkan pada Google Cloud Project ini. Aktifkan ${apiName} di Google Cloud Console lalu jalankan Uji Koneksi.`,
    };
  }

  // 3. Key invalid / authentication error
  if (
    httpStatus === 401 ||
    raw.includes('api_key_invalid') ||
    raw.includes('api key not valid') ||
    raw.includes('api_key_expired') ||
    raw.includes('missing_api_key') ||
    raw.includes('unauthenticated') ||
    raw.includes('invalid api key')
  ) {
    return {
      category: 'KEY_INVALID',
      slotStatus: 'KEY_TIDAK_VALID',
      retryable: false,
      pauseQueueImmediately: true,
      allowFailoverRotation: true,
      userGuidance:
        'API key tidak valid, kedaluwarsa, atau belum disetel pada secret server. Periksa secret backend atau pilih slot cadangan terverifikasi di Pengaturan.',
    };
  }

  // 4. Quota exceeded -> allow safe failover to verified standby slot on a DIFFERENT GCP project
  if (
    raw.includes('quota_exceeded') ||
    raw.includes('over_daily_limit') ||
    raw.includes('daily limit') ||
    raw.includes('quota exceeded') ||
    raw.includes('exceeded your quota')
  ) {
    return {
      category: 'QUOTA_EXCEEDED',
      slotStatus: 'KUOTA_HABIS',
      retryable: false,
      pauseQueueImmediately: true,
      allowFailoverRotation: true,
      userGuidance:
        'Kuota Google Maps Platform pada project ini habis. Sistem akan berpindah otomatis ke slot standby pada project berbeda yang terverifikasi jika tersedia; jika tidak tersedia, antrean dijeda aman.',
    };
  }

  // 5. Rate limited (QPS limit) -> allow backoff AND safe failover to verified standby slot on a DIFFERENT project
  if (
    httpStatus === 429 ||
    raw.includes('rate_limit') ||
    raw.includes('rate limit') ||
    raw.includes('resource_exhausted') ||
    raw.includes('too many requests') ||
    raw.includes('over_query_limit')
  ) {
    return {
      category: 'RATE_LIMITED',
      slotStatus: 'KUOTA_HABIS',
      retryable: true,
      pauseQueueImmediately: false,
      allowFailoverRotation: true,
      userGuidance:
        'Batas laju permintaan per detik (Rate Limit / QPS) tercapai. Sistem menerapkan backoff dan dapat berpindah otomatis ke slot standby project berbeda jika tersedia.',
    };
  }

  // 6. Project configuration / API restriction mismatch (403)
  if (
    httpStatus === 403 ||
    raw.includes('permission_denied') ||
    raw.includes('referer') ||
    raw.includes('ip address') ||
    raw.includes('api_key_service_blocked') ||
    raw.includes('api_key_http_referrer_blocked') ||
    raw.includes('api_key_ip_address_blocked')
  ) {
    return {
      category: 'PROJECT_CONFIGURATION_ERROR',
      slotStatus: 'PERLU_PEMERIKSAAN',
      retryable: false,
      pauseQueueImmediately: true,
      allowFailoverRotation: true,
      userGuidance:
        'Konfigurasi pembatasan API key (IP/HTTP referrer atau API restriction) menolak request dari server proxy. Pastikan key server tidak memakai HTTP Referrer restriction dan mengizinkan Places API (New) & Routes API.',
    };
  }

  // 7a. Explicit Timeout errors (distinguished as NETWORK_TIMEOUT; preserves 503 Service unavailable timeout -> NETWORK_TEMPORARY_ERROR)
  if (
    httpStatus === 408 ||
    httpStatus === 504 ||
    raw.includes('timeouterror') ||
    raw.includes('aborterror') ||
    raw.includes('timed out') ||
    raw.includes('deadline_exceeded') ||
    (raw.includes('timeout') && httpStatus !== 503)
  ) {
    return {
      category: 'NETWORK_TIMEOUT',
      slotStatus: 'KONEKSI_GAGAL',
      retryable: true,
      pauseQueueImmediately: false,
      allowFailoverRotation: false,
      userGuidance:
        'Permintaan ke Google Maps Platform melebihi batas waktu (Network Timeout). Pekerjaan dapat dicoba ulang terbatas atau dilanjutkan otomatis dari checkpoint terakhir.',
    };
  }

  // 7b. Temporary network error
  if (
    (httpStatus === 503 && raw.includes('timeout')) ||
    raw.includes('timeout') ||
    raw.includes('network') ||
    raw.includes('econnreset') ||
    raw.includes('enotfound') ||
    raw.includes('econnrefused') ||
    raw.includes('fetch failed')
  ) {
    return {
      category: 'NETWORK_TEMPORARY_ERROR',
      slotStatus: 'KONEKSI_GAGAL',
      retryable: true,
      pauseQueueImmediately: false,
      allowFailoverRotation: false,
      userGuidance:
        'Gangguan jaringan sementara saat menghubungi Google Maps Platform. Pekerjaan akan dicoba ulang secara terbatas atau dapat dilanjutkan dari checkpoint.',
    };
  }

  // 7c. Temporary upstream server error (HTTP 500/502/503)
  if (
    httpStatus === 500 ||
    httpStatus === 502 ||
    httpStatus === 503 ||
    raw.includes('internal') ||
    raw.includes('unavailable') ||
    raw.includes('backend_error')
  ) {
    return {
      category: 'INTERNAL_PROVIDER_ERROR',
      slotStatus: 'KONEKSI_GAGAL',
      retryable: true,
      pauseQueueImmediately: false,
      allowFailoverRotation: false,
      userGuidance:
        'Server Google Maps Platform mengalami gangguan sementara (5xx). Permintaan dicoba ulang terbatas dan progres aman di checkpoint.',
    };
  }

  // 8. Route not found
  if (raw.includes('zero_results') || raw.includes('route_not_found') || raw.includes('no route')) {
    return {
      category: 'ROUTE_NOT_FOUND',
      slotStatus: 'AKTIF',
      retryable: false,
      pauseQueueImmediately: false,
      allowFailoverRotation: false,
      userGuidance: 'Google Maps tidak menemukan rute valid untuk pasangan asal-tujuan dan moda ini.',
    };
  }

  // 9. Invalid request
  if (httpStatus === 400 || raw.includes('invalid_argument') || raw.includes('invalid_request')) {
    return {
      category: 'INVALID_REQUEST',
      slotStatus: 'PERLU_PEMERIKSAAN',
      retryable: false,
      pauseQueueImmediately: false,
      allowFailoverRotation: false,
      userGuidance: 'Parameter permintaan tidak valid (origin/destination/moda); hanya grup ini yang ditandai tanpa menghentikan antrean lain.',
    };
  }

  // 10. Unknown provider error
  return {
    category: 'UNKNOWN_PROVIDER_ERROR',
    slotStatus: 'KONEKSI_GAGAL',
    retryable: httpStatus !== undefined && httpStatus >= 500,
    pauseQueueImmediately: false,
    allowFailoverRotation: false,
    userGuidance: 'Terjadi error tidak dikenal dari Google Maps Platform. Periksa status layanan atau log server.',
  };
}

function createUntestedProbe(service: 'PLACES_API_NEW' | 'ROUTES_API_V2'): ApiServiceProbeResult {
  return {
    service,
    state: 'UNTESTED',
    errorCode: null,
    message: 'Belum diuji.',
    latencyMs: null,
    testedAt: null,
  };
}

export interface SlotManagerOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  secretStore?: SecretStoreProvider;
  upstreamTimeoutMs?: number;
}

export function createUpstreamTimeoutSignal(timeoutMs: number): AbortSignal | undefined {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

/**
 * Backend-only 10-Slot Google Maps API Key & Connection Manager.
 *
 * Security invariants:
 * - Persists manually entered API keys STRICTLY in Google Secret Manager (fail-closed if unconfigured).
 * - Also supports read-only fallback from backend environment variables (`GOOGLE_MAPS_API_KEY_SLOT_01`..`10`,
 *   with `SLOT_01` falling back to `GOOGLE_MAPS_API_KEY`).
 * - NEVER returns raw API keys in any view, log, error, or JSON serialization.
 * - NEVER writes secrets to local disk, browser storage (localStorage/IndexedDB), or Excel exports.
 * - NEVER auto-rotates keys to bypass QUOTA_EXCEEDED, BILLING_DISABLED, or RATE_LIMITED.
 */
export class BackendSlotManager {
  private readonly envSource: Record<string, string | undefined>;
  private readonly fetchImpl: typeof fetch;
  private readonly secretStore: SecretStoreProvider;
  private readonly upstreamTimeoutMs: number;
  private readonly slots = new Map<ApiSlotId, InternalSlotState>();
  private readonly secretManagerKeys = new Map<ApiSlotId, string>();
  private visibleSlotIds: ApiSlotId[] = ['SLOT_01'];
  private activeSlotId: ApiSlotId = 'SLOT_01';
  private safeFailoverEnabled = true;
  private secretManagerHealth: SecretManagerHealthView;
  private switchAuditLog: SlotSwitchAuditRecord[] = [];
  private physicalLogs: PhysicalApiLogRecord[] = [];

  constructor(options: SlotManagerOptions = {}) {
    this.envSource = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.secretStore = options.secretStore ?? new GoogleSecretManagerStore({env: this.envSource});
    this.upstreamTimeoutMs = options.upstreamTimeoutMs ?? 20000;
    this.secretManagerHealth = {
      configured: Boolean(
        (this.envSource.GCP_SECRET_MANAGER_PROJECT_ID || '').trim() ||
          (this.envSource.GOOGLE_CLOUD_PROJECT || '').trim() ||
          (this.envSource.GCLOUD_PROJECT || '').trim()
      ),
      ready: false,
      providerName: 'Google Secret Manager',
      projectId:
        (this.envSource.GCP_SECRET_MANAGER_PROJECT_ID || '').trim() ||
        (this.envSource.GOOGLE_CLOUD_PROJECT || '').trim() ||
        (this.envSource.GCLOUD_PROJECT || '').trim() ||
        null,
      secretPrefix: (this.envSource.GCP_SECRET_MANAGER_PREFIX || 'trisakti-route-lab').trim(),
      authMode: 'UNCONFIGURED',
      message:
        'Google Secret Manager belum diverifikasi atau belum dikonfigurasi. Penyimpanan manual memerlukan Secret Manager aktif.',
      setupSteps: SECRET_MANAGER_SETUP_STEPS,
      checkedAt: new Date().toISOString(),
    };

    for (let i = 0; i < API_SLOT_IDS.length; i++) {
      const slotId = API_SLOT_IDS[i];
      const num = i + 1;
      const padded = String(num).padStart(2, '0');
      const envVarName = `GOOGLE_MAPS_API_KEY_SLOT_${padded}`;
      const fallbackEnvVarName = num === 1 ? 'GOOGLE_MAPS_API_KEY' : null;
      const defaultProject =
        (this.envSource[`GOOGLE_MAPS_PROJECT_SLOT_${padded}`] || '').trim() ||
        (num === 1 ? (this.envSource.GOOGLE_CLOUD_PROJECT_LABEL || '').trim() || 'Maps Project Utama' : '');

      this.slots.set(slotId, {
        slotId,
        slotNumber: num,
        alias: num === 1 ? 'Maps Project Utama' : `Slot Cadangan ${padded}`,
        projectLabel: defaultProject,
        envVarName,
        fallbackEnvVarName,
        priority: num,
        updatedAt: null,
        lastTestedAt: null,
        placesProbe: createUntestedProbe('PLACES_API_NEW'),
        routesProbe: createUntestedProbe('ROUTES_API_V2'),
        lastErrorCategory: null,
        lastErrorMessage: null,
        physicalPlacesRequests: 0,
        physicalRoutesRequests: 0,
        physicalMatrixRequests: 0,
        failedRequests: 0,
        retriedRequests: 0,
      });
    }

    // Include any env-configured slots in visibleSlotIds and select the first configured slot as active
    let activePicked = false;
    for (const slotId of API_SLOT_IDS) {
      if (this.getRawKeyForSlot(slotId)) {
        this.ensureSlotVisible(slotId);
        if (!activePicked) {
          this.activeSlotId = slotId;
          activePicked = true;
        }
      }
    }
  }

  private ensureSlotVisible(slotId: ApiSlotId): void {
    if (!this.visibleSlotIds.includes(slotId)) {
      this.visibleSlotIds = [...this.visibleSlotIds, slotId].sort(
        (a, b) => API_SLOT_IDS.indexOf(a) - API_SLOT_IDS.indexOf(b)
      );
    }
  }

  /**
   * Loads persisted API keys and non-secret slot metadata from Google Secret Manager
   * on server startup/restart. Safe no-op if Secret Manager is not yet configured.
   */
  public async initialize(): Promise<SecretManagerHealthView> {
    this.secretManagerHealth = await this.secretStore.checkAvailability();
    if (!this.secretManagerHealth.ready) {
      return this.secretManagerHealth;
    }

    const [loadedKeys, persistedMeta] = await Promise.all([
      this.secretStore.loadAllSlotKeys(),
      this.secretStore.loadRegistryMetadata(),
    ]);

    this.secretManagerKeys.clear();
    for (const slotId of API_SLOT_IDS) {
      const k = loadedKeys[slotId];
      if (k && k.trim()) {
        this.secretManagerKeys.set(slotId, k.trim());
        this.ensureSlotVisible(slotId);
      }
    }

    if (persistedMeta) {
      if (this.isValidSlotId(persistedMeta.activeSlotId)) {
        this.activeSlotId = persistedMeta.activeSlotId;
      }
      if (Array.isArray(persistedMeta.visibleSlotIds)) {
        for (const id of persistedMeta.visibleSlotIds) {
          if (this.isValidSlotId(id)) this.ensureSlotVisible(id);
        }
      }
      this.safeFailoverEnabled = Boolean(persistedMeta.safeFailoverEnabled);

      for (const slotId of API_SLOT_IDS) {
        const metaItem = persistedMeta.slots?.[slotId];
        const slot = this.slots.get(slotId);
        if (metaItem && slot) {
          if (metaItem.alias) slot.alias = scrubServerSecretText(metaItem.alias).slice(0, 80);
          if (typeof metaItem.projectLabel === 'string') {
            slot.projectLabel = scrubServerSecretText(metaItem.projectLabel).slice(0, 100);
          }
          if (Number.isInteger(metaItem.priority)) {
            slot.priority = Math.max(1, Math.min(10, metaItem.priority));
          }
          slot.updatedAt = metaItem.updatedAt ?? slot.updatedAt;
        }
      }
    } else {
      // Select first configured slot if no metadata persisted yet
      for (const slotId of API_SLOT_IDS) {
        if (this.getRawKeyForSlot(slotId)) {
          this.activeSlotId = slotId;
          break;
        }
      }
    }

    this.ensureSlotVisible(this.activeSlotId);
    return this.secretManagerHealth;
  }

  public async refreshSecretManagerStatus(): Promise<SecretManagerHealthView> {
    return this.initialize();
  }

  public getSecretManagerHealth(): SecretManagerHealthView {
    return {...this.secretManagerHealth, setupSteps: [...this.secretManagerHealth.setupSteps]};
  }

  private buildRegistryMetaPayload(): PersistedSlotRegistryMeta {
    const slotsObj: PersistedSlotRegistryMeta['slots'] = {};
    for (const slotId of API_SLOT_IDS) {
      const s = this.slots.get(slotId)!;
      slotsObj[slotId] = {
        alias: s.alias,
        projectLabel: s.projectLabel,
        priority: s.priority,
        updatedAt: s.updatedAt,
      };
    }
    return {
      version: 1,
      activeSlotId: this.activeSlotId,
      visibleSlotIds: [...this.visibleSlotIds],
      safeFailoverEnabled: this.safeFailoverEnabled,
      slots: slotsObj,
      updatedAt: new Date().toISOString(),
    };
  }

  public async persistRegistryMetadataIfReady(): Promise<void> {
    if (!this.secretManagerHealth.ready) return;
    try {
      await this.secretStore.saveRegistryMetadata(this.buildRegistryMetaPayload());
    } catch {
      // Non-fatal metadata sync failure; key operations check readiness strictly
    }
  }

  public isValidSlotId(value: string): value is ApiSlotId {
    return (API_SLOT_IDS as readonly string[]).includes(value);
  }

  public getKeySourceForSlot(slotId: ApiSlotId): ApiSlotKeySource {
    if ((this.secretManagerKeys.get(slotId) || '').trim().length > 0) {
      return 'SECRET_MANAGER';
    }
    const slot = this.slots.get(slotId);
    if (!slot) return 'NONE';
    const primary = (this.envSource[slot.envVarName] || '').trim();
    if (primary) return 'ENV_VAR';
    if (slot.fallbackEnvVarName && (this.envSource[slot.fallbackEnvVarName] || '').trim()) {
      return 'ENV_VAR';
    }
    return 'NONE';
  }

  /**
   * Internal server-only secret lookup. NEVER exported over HTTP!
   * Precedence: Google Secret Manager -> Backend Environment Variable.
   */
  public getRawKeyForSlot(slotId: ApiSlotId): string {
    const smKey = (this.secretManagerKeys.get(slotId) || '').trim();
    if (smKey) return smKey;
    const slot = this.slots.get(slotId);
    if (!slot) return '';
    const primary = (this.envSource[slot.envVarName] || '').trim();
    if (primary) return primary;
    if (slot.fallbackEnvVarName) {
      return (this.envSource[slot.fallbackEnvVarName] || '').trim();
    }
    return '';
  }

  public getActiveSlotRawKey(): {slotId: ApiSlotId; slot: InternalSlotState; apiKey: string} {
    const slot = this.slots.get(this.activeSlotId)!;
    return {
      slotId: this.activeSlotId,
      slot,
      apiKey: this.getRawKeyForSlot(this.activeSlotId),
    };
  }

  /**
   * Validates and stores an API key securely into Google Secret Manager.
   * STRICT FAIL-CLOSED: refuses to save if Google Secret Manager is not configured or unreachable!
   */
  public async saveSlotApiKey(
    slotId: ApiSlotId,
    params: {apiKey: string; alias?: string; projectLabel?: string; priority?: number}
  ): Promise<ApiSlotPublicView> {
    const slot = this.slots.get(slotId);
    if (!slot) {
      throw new Error(`Slot ${slotId} tidak valid (maksimal 10 slot: SLOT_01..SLOT_10).`);
    }

    const cleanKey = (params.apiKey || '').trim();
    if (!cleanKey) {
      throw new Error('API Key wajib diisi sebelum menyimpan.');
    }
    if (cleanKey.length < 16 || cleanKey.length > 256 || /\s/.test(cleanKey)) {
      throw new Error(
        'Format API Key tidak valid (minimal 16 karakter, tanpa spasi atau karakter baris baru).'
      );
    }

    // Refresh availability right before write so we NEVER silently fall back to insecure storage
    this.secretManagerHealth = await this.secretStore.checkAvailability();
    if (!this.secretManagerHealth.ready) {
      throw new SecretManagerUnavailableError(
        this.secretManagerHealth.message,
        this.secretManagerHealth
      );
    }

    // Apply optional non-secret metadata validation first
    if (
      params.alias !== undefined ||
      params.projectLabel !== undefined ||
      params.priority !== undefined
    ) {
      this.updateSlotMetadata(slotId, {
        alias: params.alias,
        projectLabel: params.projectLabel,
        priority: params.priority,
      });
    }

    // Persist secret to Google Secret Manager
    await this.secretStore.saveSlotKey(slotId, cleanKey);

    // Update server memory & reset probes so the new key must be verified by real TEST KONEKSI
    this.secretManagerKeys.set(slotId, cleanKey);
    slot.updatedAt = new Date().toISOString();
    slot.lastTestedAt = null;
    slot.placesProbe = createUntestedProbe('PLACES_API_NEW');
    slot.routesProbe = createUntestedProbe('ROUTES_API_V2');
    slot.lastErrorCategory = null;
    slot.lastErrorMessage = null;
    this.ensureSlotVisible(slotId);

    // If current active slot had no key, auto-select this newly saved slot
    if (!this.getRawKeyForSlot(this.activeSlotId)) {
      this.activeSlotId = slotId;
    }

    await this.secretStore.saveRegistryMetadata(this.buildRegistryMetaPayload());
    return this.getPublicSlotView(slotId);
  }

  /**
   * Deletes the API key from Google Secret Manager (if stored there) and resets slot metadata/probes.
   */
  public async deleteSlotAndSecret(slotId: ApiSlotId): Promise<ApiSlotPublicView> {
    const slot = this.slots.get(slotId);
    if (!slot) {
      throw new Error(`Slot ${slotId} tidak ditemukan.`);
    }

    const hadSecretManagerKey = this.secretManagerKeys.has(slotId);
    if (hadSecretManagerKey) {
      this.secretManagerHealth = await this.secretStore.checkAvailability();
      if (!this.secretManagerHealth.ready) {
        throw new SecretManagerUnavailableError(
          this.secretManagerHealth.message,
          this.secretManagerHealth
        );
      }
      await this.secretStore.deleteSlotKey(slotId);
      this.secretManagerKeys.delete(slotId);
    }

    const view = this.resetSlot(slotId);
    slot.updatedAt = null;

    // Hide extra empty slots > SLOT_01 when deleted, unless env var still supplies a key
    if (slotId !== 'SLOT_01' && !this.getRawKeyForSlot(slotId)) {
      this.visibleSlotIds = this.visibleSlotIds.filter((id) => id !== slotId);
      if (this.activeSlotId === slotId) {
        const nextConfigured = API_SLOT_IDS.find((id) => this.getRawKeyForSlot(id).length > 0);
        this.activeSlotId = nextConfigured || 'SLOT_01';
      }
    }

    await this.persistRegistryMetadataIfReady();
    return this.getPublicSlotView(view.slotId);
  }

  /**
   * Reveals the next available slot in the API Manager UI (strictly capped at 10 slots).
   */
  public async addNextVisibleSlot(): Promise<ApiSlotId> {
    const nextSlot = API_SLOT_IDS.find((id) => !this.visibleSlotIds.includes(id));
    if (!nextSlot) {
      throw new Error('Maksimal 10 slot API Key telah tercapai (SLOT_01 s.d. SLOT_10).');
    }
    this.ensureSlotVisible(nextSlot);
    await this.persistRegistryMetadataIfReady();
    return nextSlot;
  }

  public async setSafeFailoverEnabled(enabled: boolean): Promise<void> {
    this.safeFailoverEnabled = Boolean(enabled);
    await this.persistRegistryMetadataIfReady();
  }

  public isSafeFailoverEnabled(): boolean {
    return this.safeFailoverEnabled;
  }

  /**
   * Attempts safe failover ONLY if enabled, error is auth/config (NEVER quota/billing/rate-limit!),
   * and a verified healthy standby slot exists on a DIFFERENT Google Cloud project.
   */
  public async trySafeFailoverOnError(
    failedSlotId: ApiSlotId,
    errorCategory: ProviderErrorCategory
  ): Promise<{switched: boolean; newSlotId: ApiSlotId | null; reason: string}> {
    if (!this.safeFailoverEnabled) {
      return {
        switched: false,
        newSlotId: null,
        reason: 'Failover otomatis nonaktif. Ganti slot secara manual melalui API MANAGER.',
      };
    }
    const evalResult = this.findEligibleStandbySlotForFailover(failedSlotId, errorCategory);
    if (!evalResult.allowed || !evalResult.standbySlot) {
      return {switched: false, newSlotId: null, reason: evalResult.reason};
    }
    this.activateSlot(evalResult.standbySlot.slotId, {
      reason: `Failover aman otomatis setelah ${errorCategory} pada ${failedSlotId} (project berbeda terverifikasi).`,
    });
    await this.persistRegistryMetadataIfReady();
    return {
      switched: true,
      newSlotId: evalResult.standbySlot.slotId,
      reason: evalResult.reason,
    };
  }

  private computeSlotStatus(slot: InternalSlotState): ApiSlotStatus {
    const configured = this.getRawKeyForSlot(slot.slotId).length > 0;
    if (!configured) return 'BELUM_DIISI';

    if (slot.lastErrorCategory) {
      switch (slot.lastErrorCategory) {
        case 'KEY_INVALID':
        case 'AUTHENTICATION':
          return 'KEY_TIDAK_VALID';
        case 'API_NOT_ENABLED':
          return 'API_BELUM_AKTIF';
        case 'BILLING_DISABLED':
        case 'BILLING':
          return 'BILLING_BERMASALAH';
        case 'QUOTA_EXCEEDED':
        case 'QUOTA':
        case 'RATE_LIMITED':
        case 'RATE_LIMIT':
          return 'KUOTA_HABIS';
        case 'PROJECT_CONFIGURATION_ERROR':
        case 'PERMISSION':
        case 'INVALID_REQUEST':
          return 'PERLU_PEMERIKSAAN';
        case 'NETWORK_TEMPORARY_ERROR':
        case 'NETWORK_TIMEOUT':
        case 'UNKNOWN_PROVIDER_ERROR':
        case 'INTERNAL_PROVIDER_ERROR':
          return 'KONEKSI_GAGAL';
        default:
          break;
      }
    }

    const placesOk = slot.placesProbe.state === 'OK';
    const routesOk = slot.routesProbe.state === 'OK';
    if (placesOk && routesOk) {
      return slot.slotId === this.activeSlotId ? 'AKTIF' : 'CADANGAN';
    }
    if (slot.placesProbe.state === 'UNTESTED' && slot.routesProbe.state === 'UNTESTED') {
      return 'TERSIMPAN';
    }
    return 'PERLU_PEMERIKSAAN';
  }

  private computeConnectionStatus(slot: InternalSlotState): ApiConnectionStatus {
    const configured = this.getRawKeyForSlot(slot.slotId).length > 0;

    if (slot.lastErrorCategory) {
      switch (slot.lastErrorCategory) {
        case 'KEY_INVALID':
        case 'AUTHENTICATION':
          return 'INVALID KEY';
        case 'API_NOT_ENABLED':
          return 'API NOT ENABLED';
        case 'BILLING_DISABLED':
        case 'BILLING':
          return 'BILLING ERROR';
        case 'QUOTA_EXCEEDED':
        case 'QUOTA':
        case 'RATE_LIMITED':
        case 'RATE_LIMIT':
          return 'QUOTA EXCEEDED';
        case 'PROJECT_CONFIGURATION_ERROR':
        case 'PERMISSION':
        case 'INVALID_REQUEST':
        case 'NETWORK_TEMPORARY_ERROR':
        case 'NETWORK_TIMEOUT':
        case 'UNKNOWN_PROVIDER_ERROR':
        case 'INTERNAL_PROVIDER_ERROR':
          return 'CONNECTION ERROR';
        default:
          break;
      }
    }

    if (!configured) return 'EMPTY';

    if (slot.placesProbe.state === 'OK' && slot.routesProbe.state === 'OK') {
      return 'CONNECTED';
    }
    if (slot.placesProbe.state === 'UNTESTED' && slot.routesProbe.state === 'UNTESTED') {
      return 'SAVED';
    }
    return 'CONNECTION ERROR';
  }

  public getSameProjectConflictLabels(): string[] {
    const counts = new Map<string, number>();
    for (const slot of this.slots.values()) {
      const configured = this.getRawKeyForSlot(slot.slotId).length > 0;
      const norm = slot.projectLabel.trim().toLowerCase();
      if (!norm) continue;
      if (configured || norm.length > 0) {
        counts.set(norm, (counts.get(norm) || 0) + 1);
      }
    }
    const dupesByNorm = new Map<string, string>();
    for (const slot of this.slots.values()) {
      const norm = slot.projectLabel.trim().toLowerCase();
      if (norm && (counts.get(norm) || 0) > 1 && !dupesByNorm.has(norm)) {
        dupesByNorm.set(norm, slot.projectLabel.trim());
      }
    }
    return Array.from(dupesByNorm.values());
  }

  public getPublicSlotView(slotId: ApiSlotId): ApiSlotPublicView {
    const slot = this.slots.get(slotId)!;
    const rawKey = this.getRawKeyForSlot(slotId);
    const isConfigured = rawKey.length > 0;
    const conflictLabels = new Set(this.getSameProjectConflictLabels().map((s) => s.toLowerCase()));
    const normProject = slot.projectLabel.trim().toLowerCase();
    const sameProjectGroupWarning =
      normProject && conflictLabels.has(normProject)
        ? `Peringatan: Lebih dari satu slot menunjuk pada Google Cloud Project "${slot.projectLabel.trim()}" (berbagi kuota project yang sama). Mengganti key dalam project yang sama TIDAK menambah kuota.`
        : null;

    return {
      slotId: slot.slotId,
      slotNumber: slot.slotNumber,
      alias: slot.alias,
      projectLabel: slot.projectLabel,
      envVarName: slot.envVarName,
      fallbackEnvVarName: slot.fallbackEnvVarName,
      secretNameHint: this.secretStore.getSecretIdForSlot(slot.slotId),
      priority: slot.priority,
      isConfigured,
      isActive: slot.slotId === this.activeSlotId,
      keySource: this.getKeySourceForSlot(slot.slotId),
      maskedKeyHint: maskApiKeyLast4(rawKey),
      status: this.computeSlotStatus(slot),
      connectionStatus: this.computeConnectionStatus(slot),
      updatedAt: slot.updatedAt,
      lastTestedAt: slot.lastTestedAt,
      placesProbe: {...slot.placesProbe},
      routesProbe: {...slot.routesProbe},
      lastErrorCategory: slot.lastErrorCategory,
      lastErrorMessage: slot.lastErrorMessage,
      physicalPlacesRequests: slot.physicalPlacesRequests,
      physicalRoutesRequests: slot.physicalRoutesRequests,
      sameProjectGroupWarning,
    };
  }

  public getSummary(): ApiSlotsSummaryResponse {
    const views = API_SLOT_IDS.map((id) => this.getPublicSlotView(id)).sort(
      (a, b) => a.priority - b.priority || a.slotNumber - b.slotNumber
    );
    const filledCount = views.filter((s) => s.isConfigured).length;
    const activeReadyCount = views.filter((s) => s.isActive && s.isConfigured && s.status === 'AKTIF').length;
    const standbyCount = views.filter((s) => !s.isActive && s.isConfigured).length;

    let physicalPlacesRequests = 0;
    let physicalRoutesRequests = 0;
    let physicalMatrixRequests = 0;
    let failedPhysicalRequests = 0;
    let retriedPhysicalRequests = 0;
    for (const s of this.slots.values()) {
      physicalPlacesRequests += s.physicalPlacesRequests;
      physicalRoutesRequests += s.physicalRoutesRequests;
      physicalMatrixRequests += s.physicalMatrixRequests;
      failedPhysicalRequests += s.failedRequests;
      retriedPhysicalRequests += s.retriedRequests;
    }

    const failoverCandidate = this.findEligibleStandbySlotForFailover(
      this.activeSlotId,
      'KEY_INVALID'
    );

    return {
      maxSlots: 10,
      activeSlotId: this.activeSlotId,
      filledCount,
      activeReadyCount,
      standbyCount,
      visibleSlotIds: [...this.visibleSlotIds],
      secretManager: this.getSecretManagerHealth(),
      failoverPolicy: {
        safeFailoverEnabled: this.safeFailoverEnabled,
        forbidRotationForQuotaOrBilling: false,
        nextEligibleStandbySlotId: failoverCandidate.standbySlot?.slotId ?? null,
        policyNote:
          'Failover aman berpindah otomatis ke slot standby terverifikasi (CONNECTED) pada Google Cloud Project berbeda untuk error kuota/rate-limit (QUOTA_EXCEEDED / RATE_LIMITED) serta error kunci/konfigurasi (KEY_INVALID / API_NOT_ENABLED / PROJECT_CONFIGURATION_ERROR). Rotasi untuk BILLING_DISABLED atau INVALID_REQUEST tetap dilarang.',
      },
      sameProjectConflictLabels: this.getSameProjectConflictLabels(),
      slots: views,
      switchAuditLog: [...this.switchAuditLog],
      totals: {
        physicalPlacesRequests,
        physicalRoutesRequests,
        physicalMatrixRequests,
        totalPhysicalRequests: physicalPlacesRequests + physicalRoutesRequests + physicalMatrixRequests,
        failedPhysicalRequests,
        retriedPhysicalRequests,
      },
    };
  }

  public updateSlotMetadata(
    slotId: ApiSlotId,
    patch: {alias?: string; projectLabel?: string; priority?: number}
  ): ApiSlotPublicView {
    const slot = this.slots.get(slotId);
    if (!slot) {
      throw new Error(`Slot ${slotId} tidak valid atau tidak ditemukan (maksimal 10 slot: SLOT_01..SLOT_10).`);
    }

    if (typeof patch.alias === 'string') {
      const cleanAlias = scrubServerSecretText(patch.alias).trim().slice(0, 80);
      if (cleanAlias) slot.alias = cleanAlias;
    }
    if (typeof patch.projectLabel === 'string') {
      // Strictly reject pasting an API key into the non-secret project label field!
      if (/AIza[0-9A-Za-z\-_]{16,}/.test(patch.projectLabel)) {
        throw new Error(
          'Label Google Cloud Project adalah kolom non-rahasia — DILARANG menempelkan API key di sini. Konfigurasikan key hanya melalui environment secret backend.'
        );
      }
      slot.projectLabel = patch.projectLabel.trim().slice(0, 100);
    }
    if (typeof patch.priority === 'number' && Number.isInteger(patch.priority)) {
      slot.priority = Math.max(1, Math.min(10, patch.priority));
    }
    return this.getPublicSlotView(slotId);
  }

  public activateSlot(
    slotId: ApiSlotId,
    params: {reason?: string; resumedJobCount?: number; preservedCompletedCount?: number} = {}
  ): {activeSlot: ApiSlotPublicView; auditRecord: SlotSwitchAuditRecord} {
    const target = this.slots.get(slotId);
    if (!target) {
      throw new Error(`Slot ${slotId} tidak valid atau tidak ditemukan (maksimal 10 slot: SLOT_01..SLOT_10).`);
    }
    const prevSlot = this.slots.get(this.activeSlotId) || null;
    this.activeSlotId = slotId;

    const auditRecord: SlotSwitchAuditRecord = {
      id: `sw_${Date.now()}_${slotId}`,
      timestamp: new Date().toISOString(),
      fromSlotId: prevSlot?.slotId ?? null,
      fromSlotAlias: prevSlot?.alias ?? 'Tidak Ada',
      toSlotId: target.slotId,
      toSlotAlias: target.alias,
      toProjectLabel: target.projectLabel || 'Tanpa Label Project',
      reason: scrubServerSecretText(
        params.reason || 'Pengguna memilih slot koneksi aktif di Pengaturan.'
      ),
      resumedJobCount: params.resumedJobCount ?? 0,
      preservedCompletedCount: params.preservedCompletedCount ?? 0,
    };
    this.switchAuditLog = [...this.switchAuditLog.slice(-99), auditRecord];

    return {
      activeSlot: this.getPublicSlotView(slotId),
      auditRecord,
    };
  }

  public resetSlot(slotId: ApiSlotId): ApiSlotPublicView {
    const slot = this.slots.get(slotId);
    if (!slot) throw new Error(`Slot ${slotId} tidak ditemukan.`);
    const padded = String(slot.slotNumber).padStart(2, '0');
    slot.alias = slot.slotNumber === 1 ? 'Maps Project Utama' : `Slot Cadangan ${padded}`;
    slot.projectLabel = slot.slotNumber === 1 ? 'Maps Project Utama' : '';
    slot.priority = slot.slotNumber;
    slot.lastTestedAt = null;
    slot.placesProbe = createUntestedProbe('PLACES_API_NEW');
    slot.routesProbe = createUntestedProbe('ROUTES_API_V2');
    slot.lastErrorCategory = null;
    slot.lastErrorMessage = null;
    return this.getPublicSlotView(slotId);
  }

  /**
   * Evaluates whether automatic slot failover is permitted for a provider error category.
   * Allowed for: QUOTA_EXCEEDED, QUOTA, RATE_LIMITED, RATE_LIMIT, KEY_INVALID,
   * AUTHENTICATION, API_NOT_ENABLED, PERMISSION, PROJECT_CONFIGURATION_ERROR.
   * Strictly forbidden for: BILLING_DISABLED, BILLING, INVALID_REQUEST, ROUTE_NOT_FOUND, NO_ROUTE.
   */
  public isAutoRotationAllowedForError(errorCategory: ProviderErrorCategory): boolean {
    return (
      errorCategory === 'QUOTA_EXCEEDED' ||
      errorCategory === 'QUOTA' ||
      errorCategory === 'RATE_LIMITED' ||
      errorCategory === 'RATE_LIMIT' ||
      errorCategory === 'KEY_INVALID' ||
      errorCategory === 'AUTHENTICATION' ||
      errorCategory === 'API_NOT_ENABLED' ||
      errorCategory === 'PERMISSION' ||
      errorCategory === 'PROJECT_CONFIGURATION_ERROR'
    );
  }

  /**
   * Evaluates whether failover to a tested standby slot on a DIFFERENT authorized project
   * is permitted for the given error category.
   * - Allows quota, rate-limit, auth, and API configuration errors across distinct verified GCP projects.
   * - Strictly forbids failover for BILLING_DISABLED, INVALID_REQUEST, and ROUTE_NOT_FOUND.
   * - NEVER rotates to a slot on the SAME Google Cloud Project.
   */
  public findEligibleStandbySlotForFailover(
    failedSlotId: ApiSlotId,
    errorCategory: ProviderErrorCategory
  ): {
    allowed: boolean;
    standbySlot: ApiSlotPublicView | null;
    reason: string;
  } {
    if (errorCategory === 'BILLING_DISABLED' || errorCategory === 'BILLING') {
      return {
        allowed: false,
        standbySlot: null,
        reason: `Failover slot otomatis DILARANG untuk error ${errorCategory}. Periksa status billing Google Cloud Project.`,
      };
    }

    if (!this.isAutoRotationAllowedForError(errorCategory)) {
      return {
        allowed: false,
        standbySlot: null,
        reason: `Error ${errorCategory} tidak dapat diselesaikan dengan perpindahan slot API.`,
      };
    }

    const failedSlot = this.slots.get(failedSlotId);
    const failedProject = (failedSlot?.projectLabel || '').trim().toLowerCase();

    const candidates = API_SLOT_IDS.map((id) => this.getPublicSlotView(id))
      .filter((s) => s.slotId !== failedSlotId && s.isConfigured)
      .filter((s) => s.placesProbe.state === 'OK' && s.routesProbe.state === 'OK')
      .filter((s) => {
        const p = s.projectLabel.trim().toLowerCase();
        return !failedProject || !p || p !== failedProject;
      })
      .sort((a, b) => a.priority - b.priority || a.slotNumber - b.slotNumber);

    if (candidates.length === 0) {
      return {
        allowed: false,
        standbySlot: null,
        reason:
          'Tidak ada slot cadangan terverifikasi (Places & Routes OK) pada Google Cloud Project berbeda.',
      };
    }

    return {
      allowed: true,
      standbySlot: candidates[0],
      reason: `Slot cadangan terverifikasi tersedia (${candidates[0].alias}) untuk failover setelah error ${errorCategory}.`,
    };
  }

  public recordPhysicalLog(entry: Omit<PhysicalApiLogRecord, 'id' | 'correlationId' | 'timestamp'> & {
    correlationId?: string;
    timestamp?: string;
  }): PhysicalApiLogRecord {
    const slot = entry.slotId ? this.slots.get(entry.slotId) : null;
    if (slot && entry.actuallySentToGoogle) {
      if (entry.service === 'PLACES_API_NEW') slot.physicalPlacesRequests += entry.physicalRequestCount;
      else if (entry.service === 'ROUTES_API_V2') slot.physicalRoutesRequests += entry.physicalRequestCount;
      else if (entry.service === 'ROUTE_MATRIX_V2') slot.physicalMatrixRequests += entry.physicalRequestCount;
      if (entry.providerErrorCode) slot.failedRequests += 1;
      if (entry.retryCount > 0) slot.retriedRequests += entry.retryCount;
    }

    const record: PhysicalApiLogRecord = {
      id: `plog_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      correlationId: entry.correlationId || `corr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      timestamp: entry.timestamp || new Date().toISOString(),
      routeGroupId: entry.routeGroupId,
      segmentId: entry.segmentId,
      slotId: entry.slotId,
      slotAlias: scrubServerSecretText(entry.slotAlias),
      projectLabel: scrubServerSecretText(entry.projectLabel),
      service: entry.service,
      operation: entry.operation,
      cacheOutcome: entry.cacheOutcome,
      retryCount: entry.retryCount,
      durationMs: entry.durationMs,
      httpStatus: entry.httpStatus,
      providerErrorCode: entry.providerErrorCode,
      actuallySentToGoogle: entry.actuallySentToGoogle,
      physicalRequestCount: entry.actuallySentToGoogle ? entry.physicalRequestCount : 0,
      note: scrubServerSecretText(entry.note),
    };
    this.physicalLogs = [...this.physicalLogs.slice(-999), record];
    return record;
  }

  public getPhysicalLogs(): PhysicalApiLogRecord[] {
    return [...this.physicalLogs];
  }

  public getUpstreamTimeoutMs(): number {
    return this.upstreamTimeoutMs;
  }

  public getFetchImpl(): typeof fetch {
    return this.fetchImpl;
  }

  public recordSlotError(slotId: ApiSlotId, category: ProviderErrorCategory, message: string): void {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    slot.lastErrorCategory = category;
    slot.lastErrorMessage = scrubServerSecretText(message);
  }

  /**
   * Synchronizes Places / Routes probe status from real live traffic so a slot that
   * actually served HTTP 200 traffic never remains misleadingly stuck at UNTESTED,
   * and service-specific errors immediately surface on the exact probe.
   */
  public recordLiveServiceOutcome(params: {
    slotId: ApiSlotId;
    service: 'PLACES_API_NEW' | 'ROUTES_API_V2';
    ok: boolean;
    latencyMs: number;
    errorCategory?: ProviderErrorCategory | null;
    message?: string;
  }): void {
    const slot = this.slots.get(params.slotId);
    if (!slot) return;
    const now = new Date().toISOString();
    slot.lastTestedAt = now;

    const targetKey = params.service === 'PLACES_API_NEW' ? 'placesProbe' : 'routesProbe';
    if (params.ok) {
      slot[targetKey] = {
        service: params.service,
        state: 'OK',
        errorCode: null,
        message: `${params.service === 'PLACES_API_NEW' ? 'Places API (New)' : 'Routes API v2'} aktif dan merespons (${params.latencyMs} ms).`,
        latencyMs: params.latencyMs,
        testedAt: now,
      };
      // Clear stale error if the failing service has now recovered
      const otherProbe = params.service === 'PLACES_API_NEW' ? slot.routesProbe : slot.placesProbe;
      if (otherProbe.state === 'OK' || otherProbe.state === 'UNTESTED') {
        slot.lastErrorCategory = null;
        slot.lastErrorMessage = null;
      }
      return;
    }

    const errCode = params.errorCategory || 'UNKNOWN_PROVIDER_ERROR';
    const probeState =
      errCode === 'API_NOT_ENABLED'
        ? 'NOT_ENABLED'
        : errCode === 'BILLING_DISABLED' || errCode === 'BILLING'
          ? 'BILLING_DISABLED'
          : errCode === 'QUOTA_EXCEEDED' || errCode === 'QUOTA' || errCode === 'RATE_LIMITED' || errCode === 'RATE_LIMIT'
            ? 'QUOTA_EXCEEDED'
            : 'FAILED';

    // Do not downgrade probe state for per-route input errors (ROUTE_NOT_FOUND / INVALID_REQUEST)
    if (errCode !== 'ROUTE_NOT_FOUND' && errCode !== 'NO_ROUTE' && errCode !== 'INVALID_REQUEST') {
      slot[targetKey] = {
        service: params.service,
        state: probeState,
        errorCode: errCode,
        message: scrubServerSecretText(params.message || errCode),
        latencyMs: params.latencyMs,
        testedAt: now,
      };
    }
  }

  /**
   * Minimal real connectivity test for ONE slot: probes Places API (New) and Routes API v2
   * separately without calculating any respondents!
   */
  public async testSlotConnection(slotId: ApiSlotId): Promise<ApiSlotPublicView> {
    const slot = this.slots.get(slotId);
    if (!slot) throw new Error(`Slot ${slotId} tidak ditemukan.`);

    const apiKey = this.getRawKeyForSlot(slotId);
    const now = new Date().toISOString();

    if (!apiKey) {
      slot.lastTestedAt = now;
      slot.lastErrorCategory = 'KEY_INVALID';
      slot.lastErrorMessage = `API Key untuk ${slotId} belum tersimpan di Google Secret Manager (${this.secretStore.getSecretIdForSlot(slotId)}) maupun env server (${slot.envVarName}).`;
      slot.placesProbe = {
        service: 'PLACES_API_NEW',
        state: 'FAILED',
        errorCode: 'KEY_INVALID',
        message: 'API Key belum tersimpan — 0 request dikirim ke Google.',
        latencyMs: 0,
        testedAt: now,
      };
      slot.routesProbe = {
        service: 'ROUTES_API_V2',
        state: 'FAILED',
        errorCode: 'KEY_INVALID',
        message: 'API Key belum tersimpan — 0 request dikirim ke Google.',
        latencyMs: 0,
        testedAt: now,
      };
      return this.getPublicSlotView(slotId);
    }

    // 1. Minimal Places API (New) probe (single canonical destination query, 1 result, minimal FieldMask)
    const pStart = Date.now();
    try {
      const resp = await this.fetchImpl('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'places.id,places.displayName',
        },
        body: JSON.stringify({
          textQuery: 'Universitas Trisakti Kampus A Jakarta Barat',
          languageCode: 'id',
          regionCode: 'ID',
          maxResultCount: 1,
        }),
        signal: createUpstreamTimeoutSignal(this.upstreamTimeoutMs),
      });
      const latency = Date.now() - pStart;
      const data = (await resp.json().catch(() => ({}))) as {
        error?: {status?: string; message?: string};
        places?: Array<{id?: string}>;
      };

      if (!resp.ok) {
        const cls = classifyGoogleMapsHttpError({
          httpStatus: resp.status,
          statusCode: data.error?.status,
          message: data.error?.message,
          service: 'PLACES_API_NEW',
        });
        slot.placesProbe = {
          service: 'PLACES_API_NEW',
          state:
            cls.category === 'API_NOT_ENABLED'
              ? 'NOT_ENABLED'
              : cls.category === 'BILLING_DISABLED'
                ? 'BILLING_DISABLED'
                : cls.category === 'QUOTA_EXCEEDED' || cls.category === 'RATE_LIMITED'
                  ? 'QUOTA_EXCEEDED'
                  : 'FAILED',
          errorCode: cls.category,
          message: `${cls.category}: ${scrubServerSecretText(data.error?.message || cls.userGuidance)}`,
          latencyMs: latency,
          testedAt: now,
        };
        this.recordPhysicalLog({
          routeGroupId: null,
          segmentId: null,
          slotId,
          slotAlias: slot.alias,
          projectLabel: slot.projectLabel,
          service: 'PLACES_API_NEW',
          operation: 'testSlotConnection:places:searchText',
          cacheOutcome: 'TEST_PROBE',
          retryCount: 0,
          durationMs: latency,
          httpStatus: resp.status,
          providerErrorCode: cls.category,
          actuallySentToGoogle: true,
          physicalRequestCount: 1,
          note: `Uji koneksi Places API gagal (${cls.category}).`,
        });
      } else {
        slot.placesProbe = {
          service: 'PLACES_API_NEW',
          state: 'OK',
          errorCode: null,
          message: `Places API (New) aktif dan merespons (${latency} ms).`,
          latencyMs: latency,
          testedAt: now,
        };
        this.recordPhysicalLog({
          routeGroupId: null,
          segmentId: null,
          slotId,
          slotAlias: slot.alias,
          projectLabel: slot.projectLabel,
          service: 'PLACES_API_NEW',
          operation: 'testSlotConnection:places:searchText',
          cacheOutcome: 'TEST_PROBE',
          retryCount: 0,
          durationMs: latency,
          httpStatus: resp.status,
          providerErrorCode: null,
          actuallySentToGoogle: true,
          physicalRequestCount: 1,
          note: 'Uji koneksi Places API (New) berhasil.',
        });
      }
    } catch (err) {
      const latency = Date.now() - pStart;
      const errMsg = err instanceof Error ? `${err.name}: ${err.message}` : 'Network error';
      const cls = classifyGoogleMapsHttpError({
        message: errMsg,
        service: 'PLACES_API_NEW',
      });
      slot.placesProbe = {
        service: 'PLACES_API_NEW',
        state: 'FAILED',
        errorCode: cls.category,
        message: `${cls.category}: ${scrubServerSecretText(err instanceof Error ? err.message : 'Koneksi gagal')}`,
        latencyMs: latency,
        testedAt: now,
      };
    }

    // 2. Minimal Routes API v2 probe (short 1-leg WALK check in Grogol, minimal FieldMask)
    const rStart = Date.now();
    try {
      const resp = await this.fetchImpl('https://routes.googleapis.com/directions/v2:computeRoutes', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'routes.distanceMeters',
        },
        body: JSON.stringify({
          origin: {location: {latLng: {latitude: -6.1652, longitude: 106.7897}}},
          destination: {location: {latLng: {latitude: -6.1685763, longitude: 106.7908621}}},
          travelMode: 'WALK',
          units: 'METRIC',
        }),
        signal: createUpstreamTimeoutSignal(this.upstreamTimeoutMs),
      });
      const latency = Date.now() - rStart;
      const data = (await resp.json().catch(() => ({}))) as {
        error?: {status?: string; message?: string};
        routes?: Array<{distanceMeters?: number}>;
      };

      if (!resp.ok) {
        const cls = classifyGoogleMapsHttpError({
          httpStatus: resp.status,
          statusCode: data.error?.status,
          message: data.error?.message,
          service: 'ROUTES_API_V2',
        });
        slot.routesProbe = {
          service: 'ROUTES_API_V2',
          state:
            cls.category === 'API_NOT_ENABLED'
              ? 'NOT_ENABLED'
              : cls.category === 'BILLING_DISABLED'
                ? 'BILLING_DISABLED'
                : cls.category === 'QUOTA_EXCEEDED' || cls.category === 'RATE_LIMITED'
                  ? 'QUOTA_EXCEEDED'
                  : 'FAILED',
          errorCode: cls.category,
          message: `${cls.category}: ${scrubServerSecretText(data.error?.message || cls.userGuidance)}`,
          latencyMs: latency,
          testedAt: now,
        };
        this.recordPhysicalLog({
          routeGroupId: null,
          segmentId: null,
          slotId,
          slotAlias: slot.alias,
          projectLabel: slot.projectLabel,
          service: 'ROUTES_API_V2',
          operation: 'testSlotConnection:computeRoutes',
          cacheOutcome: 'TEST_PROBE',
          retryCount: 0,
          durationMs: latency,
          httpStatus: resp.status,
          providerErrorCode: cls.category,
          actuallySentToGoogle: true,
          physicalRequestCount: 1,
          note: `Uji koneksi Routes API gagal (${cls.category}).`,
        });
      } else {
        slot.routesProbe = {
          service: 'ROUTES_API_V2',
          state: 'OK',
          errorCode: null,
          message: `Routes API v2 aktif dan merespons (${latency} ms).`,
          latencyMs: latency,
          testedAt: now,
        };
        this.recordPhysicalLog({
          routeGroupId: null,
          segmentId: null,
          slotId,
          slotAlias: slot.alias,
          projectLabel: slot.projectLabel,
          service: 'ROUTES_API_V2',
          operation: 'testSlotConnection:computeRoutes',
          cacheOutcome: 'TEST_PROBE',
          retryCount: 0,
          durationMs: latency,
          httpStatus: resp.status,
          providerErrorCode: null,
          actuallySentToGoogle: true,
          physicalRequestCount: 1,
          note: 'Uji koneksi Routes API v2 berhasil.',
        });
      }
    } catch (err) {
      const latency = Date.now() - rStart;
      const errMsg = err instanceof Error ? `${err.name}: ${err.message}` : 'Network error';
      const cls = classifyGoogleMapsHttpError({
        message: errMsg,
        service: 'ROUTES_API_V2',
      });
      slot.routesProbe = {
        service: 'ROUTES_API_V2',
        state: 'FAILED',
        errorCode: cls.category,
        message: `${cls.category}: ${scrubServerSecretText(err instanceof Error ? err.message : 'Koneksi gagal')}`,
        latencyMs: latency,
        testedAt: now,
      };
    }

    slot.lastTestedAt = now;
    const firstErr = slot.routesProbe.errorCode || slot.placesProbe.errorCode;
    slot.lastErrorCategory = firstErr;
    slot.lastErrorMessage = firstErr
      ? slot.routesProbe.errorCode
        ? slot.routesProbe.message
        : slot.placesProbe.message
      : null;

    return this.getPublicSlotView(slotId);
  }
}
