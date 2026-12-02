import {
  API_SLOT_IDS,
  type ApiServiceProbeResult,
  type ApiSlotId,
  type ApiSlotPublicView,
  type ApiSlotStatus,
  type ApiSlotsSummaryResponse,
  type PhysicalApiLogRecord,
  type ProviderErrorCategory,
  type SlotSwitchAuditRecord,
} from '../domain/types';

export interface InternalSlotState {
  slotId: ApiSlotId;
  slotNumber: number;
  alias: string;
  projectLabel: string;
  envVarName: string;
  fallbackEnvVarName: string | null;
  priority: number;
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

  // 2. API not enabled on project (MUST be distinguished from QUOTA_EXCEEDED!)
  if (
    raw.includes('api has not been used') ||
    raw.includes('not been used in project') ||
    raw.includes('api is not enabled') ||
    raw.includes('service_disabled') ||
    raw.includes('accessnotconfigured') ||
    raw.includes('enable it by visiting')
  ) {
    return {
      category: 'API_NOT_ENABLED',
      slotStatus: 'API_BELUM_AKTIF',
      retryable: false,
      pauseQueueImmediately: true,
      allowFailoverRotation: true,
      userGuidance:
        'Places API (New) atau Routes API belum diaktifkan pada Google Cloud Project ini. Aktifkan kedua API di Google Cloud Console lalu jalankan Uji Koneksi.',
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

  // 4. Quota exceeded (STRICT: NEVER auto-rotate keys to bypass quota!)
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
      allowFailoverRotation: false,
      userGuidance:
        'Kuota Google Maps Platform pada project ini habis. Antrean dijeda aman dan checkpoint disimpan. Sistem melarang rotasi key otomatis untuk mengakali batas kuota — tunggu pemulihan kuota atau pilih project sah lain yang memiliki billing/kuota sendiri.',
    };
  }

  // 5. Rate limited (QPS limit — STRICT: NEVER auto-rotate keys!)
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
      retryable: false,
      pauseQueueImmediately: true,
      allowFailoverRotation: false,
      userGuidance:
        'Batas laju permintaan per detik (Rate Limit / QPS) tercapai. Antrean dijeda aman — kurangi Max Concurrency atau tunggu sejenak tanpa melakukan rotasi key.',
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

  // 7. Temporary network / timeout error (safe limited backoff retry)
  if (
    httpStatus === 408 ||
    httpStatus === 502 ||
    httpStatus === 503 ||
    httpStatus === 504 ||
    raw.includes('timeout') ||
    raw.includes('deadline_exceeded') ||
    raw.includes('network') ||
    raw.includes('econnreset') ||
    raw.includes('enotfound') ||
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
      userGuidance: 'Parameter permintaan tidak valid; tidak dicoba ulang otomatis.',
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
}

/**
 * Backend-only 10-Slot Google Maps API Key & Connection Manager (MASTER COMMAND §1–§2).
 *
 * Security invariants:
 * - Reads API keys strictly from backend environment variables (`GOOGLE_MAPS_API_KEY_SLOT_01`..`10`,
 *   with `SLOT_01` falling back to `GOOGLE_MAPS_API_KEY`).
 * - NEVER returns raw API keys in any view, log, error, or JSON serialization.
 * - NEVER writes secrets to disk, browser storage, or frontend bundles.
 * - NEVER auto-rotates keys to bypass QUOTA_EXCEEDED, BILLING_DISABLED, or RATE_LIMITED.
 */
export class BackendSlotManager {
  private readonly envSource: Record<string, string | undefined>;
  private readonly fetchImpl: typeof fetch;
  private readonly slots = new Map<ApiSlotId, InternalSlotState>();
  private activeSlotId: ApiSlotId = 'SLOT_01';
  private switchAuditLog: SlotSwitchAuditRecord[] = [];
  private physicalLogs: PhysicalApiLogRecord[] = [];

  constructor(options: SlotManagerOptions = {}) {
    this.envSource = options.env ?? process.env;
    this.fetchImpl = options.fetchImpl ?? fetch;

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

    // Automatically select the first configured slot as active (defaults to SLOT_01)
    for (const slotId of API_SLOT_IDS) {
      if (this.getRawKeyForSlot(slotId)) {
        this.activeSlotId = slotId;
        break;
      }
    }
  }

  public isValidSlotId(value: string): value is ApiSlotId {
    return (API_SLOT_IDS as readonly string[]).includes(value);
  }

  /**
   * Internal server-only secret lookup. NEVER exported over HTTP!
   */
  public getRawKeyForSlot(slotId: ApiSlotId): string {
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
      return slot.slotId === this.activeSlotId ? 'TERSIMPAN' : 'TERSIMPAN';
    }
    return 'PERLU_PEMERIKSAAN';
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
      priority: slot.priority,
      isConfigured,
      isActive: slot.slotId === this.activeSlotId,
      maskedKeyHint: maskApiKeyLast4(rawKey),
      status: this.computeSlotStatus(slot),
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

    return {
      maxSlots: 10,
      activeSlotId: this.activeSlotId,
      filledCount,
      activeReadyCount,
      standbyCount,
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
   * Strict compliance check (MASTER COMMAND §2):
   * Returns false for QUOTA_EXCEEDED, BILLING_DISABLED, and RATE_LIMITED so
   * automatic key rotation is strictly prohibited for quota/billing/rate-limit errors.
   */
  public isAutoRotationAllowedForError(errorCategory: ProviderErrorCategory): boolean {
    if (
      errorCategory === 'QUOTA_EXCEEDED' ||
      errorCategory === 'QUOTA' ||
      errorCategory === 'BILLING_DISABLED' ||
      errorCategory === 'BILLING' ||
      errorCategory === 'RATE_LIMITED' ||
      errorCategory === 'RATE_LIMIT'
    ) {
      return false;
    }
    return false;
  }

  /**
   * Evaluates whether failover to a tested standby slot on a DIFFERENT authorized project
   * is permitted for the given error category.
   * STRICT POLICY (MASTER COMMAND §2):
   * - NEVER rotate on QUOTA_EXCEEDED, BILLING_DISABLED, or RATE_LIMITED!
   * - NEVER rotate to a slot on the SAME Google Cloud Project!
   * - Only suggests a pre-tested healthy standby slot on a DIFFERENT project for auth/config errors.
   */
  public findEligibleStandbySlotForFailover(
    failedSlotId: ApiSlotId,
    errorCategory: ProviderErrorCategory
  ): {
    allowed: boolean;
    standbySlot: ApiSlotPublicView | null;
    reason: string;
  } {
    if (
      errorCategory === 'QUOTA_EXCEEDED' ||
      errorCategory === 'QUOTA' ||
      errorCategory === 'BILLING_DISABLED' ||
      errorCategory === 'BILLING' ||
      errorCategory === 'RATE_LIMITED' ||
      errorCategory === 'RATE_LIMIT'
    ) {
      return {
        allowed: false,
        standbySlot: null,
        reason: `Rotasi key otomatis DILARANG untuk error ${errorCategory}. Jeda antrean, simpan checkpoint, dan selesaikan kuota/billing secara sah.`,
      };
    }

    if (
      errorCategory !== 'KEY_INVALID' &&
      errorCategory !== 'AUTHENTICATION' &&
      errorCategory !== 'API_NOT_ENABLED' &&
      errorCategory !== 'PROJECT_CONFIGURATION_ERROR'
    ) {
      return {
        allowed: false,
        standbySlot: null,
        reason: `Error ${errorCategory} tidak memerlukan perpindahan slot.`,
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

  public recordSlotError(slotId: ApiSlotId, category: ProviderErrorCategory, message: string): void {
    const slot = this.slots.get(slotId);
    if (!slot) return;
    slot.lastErrorCategory = category;
    slot.lastErrorMessage = scrubServerSecretText(message);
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
      slot.lastErrorMessage = `Secret lingkungan server ${slot.envVarName}${slot.fallbackEnvVarName ? ` / ${slot.fallbackEnvVarName}` : ''} belum disetel.`;
      slot.placesProbe = {
        service: 'PLACES_API_NEW',
        state: 'FAILED',
        errorCode: 'KEY_INVALID',
        message: 'Secret server belum disetel — 0 request dikirim ke Google.',
        latencyMs: 0,
        testedAt: now,
      };
      slot.routesProbe = {
        service: 'ROUTES_API_V2',
        state: 'FAILED',
        errorCode: 'KEY_INVALID',
        message: 'Secret server belum disetel — 0 request dikirim ke Google.',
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
      const cls = classifyGoogleMapsHttpError({
        message: err instanceof Error ? err.message : 'Network error',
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
      const cls = classifyGoogleMapsHttpError({
        message: err instanceof Error ? err.message : 'Network error',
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
