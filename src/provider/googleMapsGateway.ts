import {
  DEFAULT_CACHE_TTL_DAYS,
  type ApiServiceProbeResult,
  type ApiServiceProbeState,
  type ApiSlotId,
  type ApiSlotPublicView,
  type ApiSlotsSummaryResponse,
  type ApiSlotStatus,
  type CanonicalModeId,
  type CanonicalPlace,
  type DepartureTimeProfile,
  type GeographicResolution,
  type ModeSegmentPlan,
  type OriginPrecisionClass,
  type PhysicalApiLogRecord,
  type ProviderErrorCategory,
  type ProviderTravelMode,
  type RespondentModePlan,
  type RouteCandidateInput,
  type RouteSegmentResult,
  type SecretManagerHealthView,
} from '../domain/types';
import {
  getAvailableTransitServicesForRegion,
  getTransitServiceByCanonicalMode,
  verifyInterSegmentTransfer,
  verifyTransitServiceEvidence,
} from '../intelligence/transitRegistry';
import {computeGeodesicMeters} from '../routing/distanceValidation';

export const DEFAULT_TRISAKTI_DESTINATION: CanonicalPlace = {
  placeId: 'ChIJIb9r3Vz2aS4RBnoMDT-C5Ow',
  displayName: 'Universitas Trisakti Kampus A',
  formattedAddress:
    'Universitas Trisakti Kampus A, Jalan Kyai Tapa No. 1, Grogol, Jakarta Barat, Indonesia',
  lat: -6.1685763,
  lng: 106.7908621,
  precision: 'EXACT_ADDRESS',
  source: 'USER_SELECTED',
  retrievedAt: '2026-12-01T00:00:00.000Z',
  expiresAt: '2099-12-31T23:59:59.000Z', // Canonical fixed research destination
};

export function computeCacheExpiryIso(fromIso?: string, ttlDays = DEFAULT_CACHE_TTL_DAYS): string {
  const base = fromIso ? Date.parse(fromIso) : Date.now();
  const validBase = Number.isFinite(base) ? base : Date.now();
  return new Date(validBase + ttlDays * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Strips potential API keys, bearer tokens, email addresses, and phone numbers
 * before persisting logs, errors, or exporting diagnostic artifacts.
 */
export function scrubSensitiveText(input: string): string {
  if (!input) return '';
  return input
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, '[REDACTED_API_KEY]')
    .replace(/([?&](?:key|api_key|apikey|token)=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi, '$1[REDACTED]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[REDACTED_EMAIL]')
    .replace(/(?:\+62|62|0)8[1-9][0-9\-.\s]{7,13}/g, '[REDACTED_PHONE]');
}

export type ProviderServiceHint = 'PLACES_API_NEW' | 'ROUTES_API_V2' | 'ROUTE_MATRIX_V2';

const ALL_PROVIDER_ERROR_CATEGORIES = new Set<string>([
  'KEY_INVALID',
  'AUTHENTICATION',
  'API_NOT_ENABLED',
  'PERMISSION',
  'BILLING_DISABLED',
  'BILLING',
  'PROJECT_CONFIGURATION_ERROR',
  'QUOTA_EXCEEDED',
  'QUOTA',
  'RATE_LIMITED',
  'RATE_LIMIT',
  'NETWORK_TEMPORARY_ERROR',
  'NETWORK_TIMEOUT',
  'INVALID_REQUEST',
  'ROUTE_NOT_FOUND',
  'NO_ROUTE',
  'MODE_UNSUPPORTED',
  'SERVICE_UNVERIFIED',
  'UNKNOWN_PROVIDER_ERROR',
  'INTERNAL_PROVIDER_ERROR',
]);

export class ProviderGatewayError extends Error {
  public readonly category: ProviderErrorCategory;
  public readonly httpStatus?: number;
  public readonly retryable: boolean;
  public readonly pauseBatchImmediately: boolean;
  public readonly userActionHint: string;
  public readonly serviceHint: ProviderServiceHint | null;
  public readonly failoverSwitchedToSlotId: ApiSlotId | null;

  constructor(params: {
    category: ProviderErrorCategory;
    message: string;
    httpStatus?: number;
    retryable?: boolean;
    pauseBatchImmediately?: boolean;
    userActionHint?: string;
    serviceHint?: ProviderServiceHint | null;
    failoverSwitchedToSlotId?: ApiSlotId | null;
  }) {
    super(scrubSensitiveText(params.message));
    this.name = 'ProviderGatewayError';
    this.category = params.category;
    this.httpStatus = params.httpStatus;
    this.serviceHint = params.serviceHint ?? null;
    this.failoverSwitchedToSlotId = params.failoverSwitchedToSlotId ?? null;

    const defaultPause =
      params.category === 'KEY_INVALID' ||
      params.category === 'AUTHENTICATION' ||
      params.category === 'API_NOT_ENABLED' ||
      params.category === 'PERMISSION' ||
      params.category === 'BILLING_DISABLED' ||
      params.category === 'BILLING' ||
      params.category === 'PROJECT_CONFIGURATION_ERROR' ||
      params.category === 'QUOTA_EXCEEDED' ||
      params.category === 'QUOTA' ||
      params.category === 'SERVICE_UNVERIFIED';
    const defaultRetryable =
      params.category === 'RATE_LIMITED' ||
      params.category === 'RATE_LIMIT' ||
      params.category === 'NETWORK_TEMPORARY_ERROR' ||
      params.category === 'NETWORK_TIMEOUT' ||
      params.category === 'INTERNAL_PROVIDER_ERROR';

    this.pauseBatchImmediately = params.pauseBatchImmediately ?? defaultPause;
    this.retryable = params.retryable ?? defaultRetryable;
    this.userActionHint = params.userActionHint ?? buildUserActionHint(params.category, this.serviceHint);
  }
}

export function buildUserActionHint(
  category: ProviderErrorCategory,
  serviceHint?: ProviderServiceHint | null
): string {
  switch (category) {
    case 'KEY_INVALID':
    case 'AUTHENTICATION':
      return 'KEY_INVALID: API key pada slot aktif tidak valid atau belum terkonfigurasi di secret server. Periksa secret backend, klik Uji Koneksi di Pengaturan, lalu lanjutkan batch.';
    case 'API_NOT_ENABLED':
    case 'PERMISSION': {
      const apiLabel =
        serviceHint === 'PLACES_API_NEW'
          ? 'Places API (New)'
          : serviceHint === 'ROUTES_API_V2' || serviceHint === 'ROUTE_MATRIX_V2'
            ? 'Routes API v2'
            : 'Places API (New) atau Routes API v2';
      return `API_NOT_ENABLED: ${apiLabel} belum diaktifkan pada Google Cloud project ini. Aktifkan ${apiLabel} di Google Cloud Console lalu jalankan Uji Koneksi.`;
    }
    case 'BILLING_DISABLED':
    case 'BILLING':
      return 'BILLING_DISABLED: Billing belum aktif pada Google Cloud project ini. Aktifkan billing atau ganti ke slot project lain secara manual di Pengaturan — hasil selesai tetap aman.';
    case 'PROJECT_CONFIGURATION_ERROR':
      return 'PROJECT_CONFIGURATION_ERROR: Pembatasan key/IP/referrer atau konfigurasi Google Cloud project menolak permintaan server proxy. Pastikan key server tidak memakai HTTP referrer restriction dan mengizinkan Places API (New) & Routes API.';
    case 'QUOTA_EXCEEDED':
    case 'QUOTA':
      return 'QUOTA_EXCEEDED: Kuota Google Maps Platform pada project slot ini habis. Sistem menjeda batch tanpa rotasi otomatis; tunggu pemulihan kuota atau pilih slot project berbeda secara sah di Pengaturan.';
    case 'RATE_LIMITED':
    case 'RATE_LIMIT':
      return 'RATE_LIMITED: Batas laju QPS tercapai. Sistem menerapkan backoff pada slot yang sama (tanpa rotasi key otomatis); lanjutkan batch atau turunkan Max Concurrency.';
    case 'NETWORK_TIMEOUT':
      return 'NETWORK_TIMEOUT: Permintaan ke server Google Maps melebihi batas waktu. Progres aman di checkpoint dan antrean dapat dilanjutkan otomatis.';
    case 'NETWORK_TEMPORARY_ERROR':
      return 'NETWORK_TEMPORARY_ERROR: Gangguan jaringan sementara ke server Google Maps Platform. Pekerjaan dapat dilanjutkan aman dari checkpoint terakhir.';
    case 'INTERNAL_PROVIDER_ERROR':
      return 'INTERNAL_PROVIDER_ERROR: Server Google Maps Platform mengalami gangguan sementara (5xx). Progres aman di checkpoint dan dapat dilanjutkan.';
    case 'INVALID_REQUEST':
      return 'INVALID_REQUEST: Parameter lokasi asal, tujuan, atau moda ditolak Google Maps Platform. Grup ini ditandai tanpa menghentikan antrean lain.';
    case 'ROUTE_NOT_FOUND':
    case 'NO_ROUTE':
      return 'ROUTE_NOT_FOUND: Google Maps Routes API tidak menemukan rute jaringan valid untuk moda dan pasangan asal-tujuan ini.';
    case 'MODE_UNSUPPORTED':
      return 'MODE_UNSUPPORTED: Moda responden tidak didukung pada jaringan rute provider untuk pasangan lokasi ini.';
    case 'SERVICE_UNVERIFIED':
      return 'SERVICE_UNVERIFIED: Layanan API slot belum terverifikasi atau rute transit generik belum terbukti sesuai moda responden.';
    case 'UNKNOWN_PROVIDER_ERROR':
      return 'UNKNOWN_PROVIDER_ERROR: Terjadi error tidak dikenal dari Google Maps Platform. Periksa status layanan atau log server.';
  }
}

export function classifyProviderError(params: {
  httpStatus?: number;
  errorCode?: string;
  message?: string;
  service?: ProviderServiceHint | null;
  retryable?: boolean;
  pauseBatchImmediately?: boolean;
  failoverSwitchedToSlotId?: ApiSlotId | null;
}): ProviderGatewayError {
  const status = params.httpStatus;
  const codeUpper = (params.errorCode || '').toUpperCase().trim();
  const raw = `${params.errorCode || ''} ${params.message || ''}`.toLowerCase();
  const inferredService: ProviderServiceHint | null =
    params.service ??
    (raw.includes('places api') || raw.includes('places.googleapis.com')
      ? 'PLACES_API_NEW'
      : raw.includes('routes api') || raw.includes('routes.googleapis.com')
        ? 'ROUTES_API_V2'
        : null);

  // Direct backend classification passthrough for ALL valid ProviderErrorCategory values
  if (ALL_PROVIDER_ERROR_CATEGORIES.has(codeUpper)) {
    return new ProviderGatewayError({
      category: codeUpper as ProviderErrorCategory,
      httpStatus: status,
      message: params.message || codeUpper,
      serviceHint: inferredService,
      retryable: params.retryable,
      pauseBatchImmediately: params.pauseBatchImmediately,
      failoverSwitchedToSlotId: params.failoverSwitchedToSlotId,
    });
  }

  if (
    raw.includes('billing') ||
    raw.includes('billing_not_enabled') ||
    raw.includes('enable billing')
  ) {
    return new ProviderGatewayError({
      category: 'BILLING_DISABLED',
      httpStatus: status,
      message: params.message || 'Billing belum aktif pada Google Cloud project.',
      serviceHint: inferredService,
      failoverSwitchedToSlotId: params.failoverSwitchedToSlotId,
    });
  }

  if (
    raw.includes('api_key_invalid') ||
    raw.includes('api key not valid') ||
    raw.includes('missing_api_key') ||
    raw.includes('unauthenticated') ||
    status === 401
  ) {
    return new ProviderGatewayError({
      category: 'KEY_INVALID',
      httpStatus: status,
      message: params.message || 'API key Google Maps tidak valid atau belum terkonfigurasi di server.',
      serviceHint: inferredService,
      failoverSwitchedToSlotId: params.failoverSwitchedToSlotId,
    });
  }

  if (
    raw.includes('rate_limit') ||
    raw.includes('rate limit') ||
    raw.includes('too many requests') ||
    raw.includes('over_query_limit') ||
    raw.includes('per second') ||
    raw.includes('qps')
  ) {
    return new ProviderGatewayError({
      category: 'RATE_LIMITED',
      httpStatus: status,
      message: params.message || 'Batas laju permintaan (rate limit) tercapai.',
      serviceHint: inferredService,
    });
  }

  if (
    raw.includes('quota') ||
    raw.includes('over_daily_limit') ||
    raw.includes('daily limit') ||
    raw.includes('quota_exceeded')
  ) {
    return new ProviderGatewayError({
      category: 'QUOTA_EXCEEDED',
      httpStatus: status,
      message: params.message || 'Kuota Google Maps API habis.',
      serviceHint: inferredService,
    });
  }

  if (status === 429 || raw.includes('resource_exhausted')) {
    return new ProviderGatewayError({
      category: 'RATE_LIMITED',
      httpStatus: status,
      message: params.message || 'Batas laju permintaan (rate limit) tercapai.',
      serviceHint: inferredService,
    });
  }

  if (
    raw.includes('not been used in project') ||
    raw.includes('api is not enabled') ||
    raw.includes('service_disabled') ||
    raw.includes('access_not_configured') ||
    raw.includes('accessnotconfigured')
  ) {
    return new ProviderGatewayError({
      category: 'API_NOT_ENABLED',
      httpStatus: status,
      message:
        params.message ||
        `${inferredService === 'PLACES_API_NEW' ? 'Places API (New)' : inferredService === 'ROUTES_API_V2' ? 'Routes API v2' : 'Places API / Routes API'} belum aktif di Google Cloud project.`,
      serviceHint: inferredService,
      failoverSwitchedToSlotId: params.failoverSwitchedToSlotId,
    });
  }

  if (
    status === 403 ||
    raw.includes('permission_denied') ||
    raw.includes('request_denied') ||
    raw.includes('referer') ||
    raw.includes('ip address')
  ) {
    return new ProviderGatewayError({
      category: 'PROJECT_CONFIGURATION_ERROR',
      httpStatus: status,
      message: params.message || 'Konfigurasi/pembatasan API key pada Google Cloud project menolak permintaan server.',
      serviceHint: inferredService,
      failoverSwitchedToSlotId: params.failoverSwitchedToSlotId,
    });
  }

  if (
    status === 408 ||
    status === 504 ||
    raw.includes('timeouterror') ||
    raw.includes('aborterror') ||
    raw.includes('timed out') ||
    raw.includes('timeout') ||
    raw.includes('deadline_exceeded') ||
    raw.includes('abort')
  ) {
    return new ProviderGatewayError({
      category: 'NETWORK_TIMEOUT',
      httpStatus: status,
      message: params.message || 'Permintaan jaringan ke provider melebihi batas waktu (timeout).',
      serviceHint: inferredService,
    });
  }

  if (
    raw.includes('failed to fetch') ||
    raw.includes('networkerror') ||
    raw.includes('econnreset') ||
    raw.includes('enotfound') ||
    raw.includes('fetch failed')
  ) {
    return new ProviderGatewayError({
      category: 'NETWORK_TEMPORARY_ERROR',
      httpStatus: status,
      message: params.message || 'Gangguan jaringan sementara saat menghubungi provider.',
      serviceHint: inferredService,
    });
  }

  if (
    status === 500 ||
    status === 502 ||
    status === 503 ||
    raw.includes('internal') ||
    raw.includes('unavailable') ||
    raw.includes('backend_error')
  ) {
    return new ProviderGatewayError({
      category: 'INTERNAL_PROVIDER_ERROR',
      httpStatus: status,
      message: params.message || `Gangguan sementara server provider (HTTP ${status || 503}).`,
      serviceHint: inferredService,
    });
  }

  if (raw.includes('zero_results') || raw.includes('no_route') || raw.includes('no route') || raw.includes('route_not_found')) {
    return new ProviderGatewayError({
      category: 'ROUTE_NOT_FOUND',
      httpStatus: status,
      retryable: false,
      pauseBatchImmediately: false,
      message: params.message || 'Tidak ditemukan rute valid pada jaringan provider.',
      serviceHint: inferredService,
    });
  }

  if (status === 400 || raw.includes('invalid_argument') || raw.includes('invalid_request')) {
    return new ProviderGatewayError({
      category: 'INVALID_REQUEST',
      httpStatus: status,
      retryable: false,
      pauseBatchImmediately: false,
      message: params.message || 'Permintaan rute tidak valid.',
      serviceHint: inferredService,
    });
  }

  return new ProviderGatewayError({
    category: 'UNKNOWN_PROVIDER_ERROR',
    httpStatus: status,
    message: params.message || `Kesalahan provider tidak dikenal (HTTP ${status || 'N/A'}).`,
    serviceHint: inferredService,
  });
}

export interface ProviderHealthStatus {
  mode: 'SERVER_PROXY' | 'MOCK';
  proxyConfigured: boolean;
  liveVerified?: boolean;
  activeSlotId?: ApiSlotId;
  activeSlotAlias?: string;
  maskedKeyHint?: string | null;
  slotStatus?: ApiSlotStatus;
  placesApiState?: ApiServiceProbeState;
  routesApiState?: ApiServiceProbeState;
  filledSlots?: number;
  standbySlots?: number;
  projectLabel: string;
  checkedAt: string;
  message: string;
}

export interface ComputeRoutesRequest {
  origin: CanonicalPlace;
  destination: CanonicalPlace;
  travelMode: ProviderTravelMode;
  expectedCanonicalModeId: CanonicalModeId;
  departureProfile: DepartureTimeProfile;
  regionHint?: {kecamatan: string; kotaKabupaten: string};
  routeGroupId?: string;
  segmentId?: string;
}

export interface ComputeRoutesResponse {
  candidates: RouteCandidateInput[];
  physicalRequests: number;
  billableElements: number;
}

export interface ComputeMatrixRequest {
  origins: CanonicalPlace[];
  destination: CanonicalPlace;
  travelMode: 'DRIVE' | 'TWO_WHEELER' | 'WALK';
}

export interface ComputeMatrixResponse {
  elements: Array<{
    originIndex: number;
    distanceMeters: number | null;
    durationSeconds: number | null;
    condition: string;
  }>;
  physicalRequests: number;
  billableElements: number;
}

export interface RouteProviderGateway {
  readonly mode: 'SERVER_PROXY' | 'MOCK';
  healthCheck(): Promise<ProviderHealthStatus>;
  resolvePlace(params: {
    query: string;
    expectedPrecision: OriginPrecisionClass;
    routeGroupId?: string;
  }): Promise<{place: CanonicalPlace; physicalRequests: number}>;
  computeRoutes(req: ComputeRoutesRequest): Promise<ComputeRoutesResponse>;
  computeMatrix(req: ComputeMatrixRequest): Promise<ComputeMatrixResponse>;
}

// ============================================================================
// SERVER PROXY GATEWAY (Live Google Maps Platform via /api/maps/*)
// ============================================================================

function parseDurationSeconds(durationStr: unknown): number | null {
  if (typeof durationStr === 'number' && Number.isFinite(durationStr)) return Math.round(durationStr);
  if (typeof durationStr === 'string') {
    const m = durationStr.match(/^(\d+(?:\.\d+)?)s$/);
    if (m) return Math.round(parseFloat(m[1]));
  }
  return null;
}

function makeClientTimeoutSignal(timeoutMs: number): AbortSignal | undefined {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return undefined;
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

export class ServerProxyMapsGateway implements RouteProviderGateway {
  public readonly mode = 'SERVER_PROXY' as const;
  private readonly baseUrl: string;
  private readonly requestTimeoutMs: number;

  constructor(baseUrl = '', options: {requestTimeoutMs?: number} = {}) {
    this.baseUrl = baseUrl;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 25000;
  }

  async healthCheck(): Promise<ProviderHealthStatus> {
    try {
      const resp = await fetch(`${this.baseUrl}/api/health`);
      if (!resp.ok) {
        return {
          mode: 'SERVER_PROXY',
          proxyConfigured: false,
          liveVerified: false,
          projectLabel: 'Server tidak terjangkau',
          checkedAt: new Date().toISOString(),
          message: `Endpoint kesehatan server mengembalikan HTTP ${resp.status}.`,
        };
      }
      const data = (await resp.json()) as {
        proxyConfigured?: boolean;
        liveVerified?: boolean;
        activeSlotId?: ApiSlotId;
        activeSlotAlias?: string;
        maskedKeyHint?: string | null;
        slotStatus?: ApiSlotStatus;
        placesApiState?: ApiServiceProbeState;
        routesApiState?: ApiServiceProbeState;
        filledSlots?: number;
        standbySlots?: number;
        projectLabel?: string;
        message?: string;
      };
      return {
        mode: 'SERVER_PROXY',
        proxyConfigured: Boolean(data.proxyConfigured),
        liveVerified: Boolean(data.liveVerified),
        activeSlotId: data.activeSlotId,
        activeSlotAlias: data.activeSlotAlias,
        maskedKeyHint: data.maskedKeyHint ?? null,
        slotStatus: data.slotStatus,
        placesApiState: data.placesApiState,
        routesApiState: data.routesApiState,
        filledSlots: data.filledSlots ?? 0,
        standbySlots: data.standbySlots ?? 0,
        projectLabel: data.projectLabel || 'Default Project',
        checkedAt: new Date().toISOString(),
        message:
          data.message ||
          (data.proxyConfigured
            ? 'Server proxy Google Maps siap digunakan.'
            : 'Secret Google Maps API belum terkonfigurasi di lingkungan server. Mode LIVE dinonaktifkan; Anda tetap dapat meninjau Preflight, Cache Layer 1, atau Simulasi Dry-Run (0 API call).'),
      };
    } catch (err) {
      return {
        mode: 'SERVER_PROXY',
        proxyConfigured: false,
        liveVerified: false,
        projectLabel: 'Offline',
        checkedAt: new Date().toISOString(),
        message: scrubSensitiveText(err instanceof Error ? err.message : 'Gagal menghubungi server proxy.'),
      };
    }
  }

  async getSlotsSummary(): Promise<ApiSlotsSummaryResponse> {
    const resp = await fetch(`${this.baseUrl}/api/slots`);
    if (!resp.ok) {
      throw new Error(`Gagal memuat daftar slot API (HTTP ${resp.status}).`);
    }
    return (await resp.json()) as ApiSlotsSummaryResponse;
  }

  async updateSlot(
    slotId: ApiSlotId,
    body: {alias?: string; projectLabel?: string; priority?: number}
  ): Promise<{slot: ApiSlotPublicView; summary: ApiSlotsSummaryResponse}> {
    const resp = await fetch(`${this.baseUrl}/api/slots/${encodeURIComponent(slotId)}`, {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
    });
    const payload = (await resp.json().catch(() => ({}))) as {
      error?: {message?: string};
      slot?: ApiSlotPublicView;
      summary?: ApiSlotsSummaryResponse;
    };
    if (!resp.ok || !payload.slot || !payload.summary) {
      throw new Error(payload.error?.message || `Gagal menyimpan metadata ${slotId}.`);
    }
    return {slot: payload.slot, summary: payload.summary};
  }

  async activateSlot(
    slotId: ApiSlotId,
    meta?: {reason?: string; resumedJobCount?: number; preservedCompletedCount?: number}
  ): Promise<{slot: ApiSlotPublicView; summary: ApiSlotsSummaryResponse}> {
    const resp = await fetch(`${this.baseUrl}/api/slots/${encodeURIComponent(slotId)}/activate`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(meta || {}),
    });
    const payload = (await resp.json().catch(() => ({}))) as {
      error?: {message?: string};
      slot?: ApiSlotPublicView;
      activeSlot?: ApiSlotPublicView;
      summary?: ApiSlotsSummaryResponse;
    };
    const resolvedSlot = payload.slot ?? payload.activeSlot;
    if (!resp.ok || !resolvedSlot || !payload.summary) {
      throw new Error(payload.error?.message || `Gagal mengaktifkan ${slotId}.`);
    }
    return {slot: resolvedSlot, summary: payload.summary};
  }

  async testSlot(slotId: ApiSlotId): Promise<{
    ok: boolean;
    slot: ApiSlotPublicView;
    placesProbe: ApiServiceProbeResult;
    routesProbe: ApiServiceProbeResult;
    summary: ApiSlotsSummaryResponse;
  }> {
    const resp = await fetch(`${this.baseUrl}/api/slots/${encodeURIComponent(slotId)}/test`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
    });
    const payload = (await resp.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: {message?: string};
      slot?: ApiSlotPublicView;
      placesProbe?: ApiServiceProbeResult;
      routesProbe?: ApiServiceProbeResult;
      summary?: ApiSlotsSummaryResponse;
    };
    const placesProbe = payload.placesProbe ?? payload.slot?.placesProbe;
    const routesProbe = payload.routesProbe ?? payload.slot?.routesProbe;
    if (!resp.ok || !payload.slot || !placesProbe || !routesProbe || !payload.summary) {
      throw new Error(payload.error?.message || `Gagal menguji koneksi ${slotId}.`);
    }
    const ok =
      typeof payload.ok === 'boolean'
        ? payload.ok
        : placesProbe.state === 'OK' && routesProbe.state === 'OK';
    return {
      ok,
      slot: payload.slot,
      placesProbe,
      routesProbe,
      summary: payload.summary,
    };
  }

  async saveSlotKey(
    slotId: ApiSlotId,
    body: {apiKey: string; alias?: string; projectLabel?: string; priority?: number}
  ): Promise<{slot: ApiSlotPublicView; summary: ApiSlotsSummaryResponse; message: string}> {
    const resp = await fetch(`${this.baseUrl}/api/slots/${encodeURIComponent(slotId)}/key`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
    });
    const payload = (await resp.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: {code?: string; message?: string; secretManager?: SecretManagerHealthView};
      slot?: ApiSlotPublicView;
      summary?: ApiSlotsSummaryResponse;
      message?: string;
    };
    if (!resp.ok || !payload.slot || !payload.summary) {
      const code = payload.error?.code ? `[${payload.error.code}] ` : '';
      const err = new Error(
        `${code}${payload.error?.message || `Gagal menyimpan API Key untuk ${slotId} (HTTP ${resp.status}).`}`
      ) as Error & {code?: string; summary?: ApiSlotsSummaryResponse};
      err.code = payload.error?.code;
      err.summary = payload.summary;
      throw err;
    }
    return {
      slot: payload.slot,
      summary: payload.summary,
      message: payload.message || `API Key untuk ${slotId} tersimpan di Google Secret Manager.`,
    };
  }

  async addSlot(): Promise<{slotId: ApiSlotId; summary: ApiSlotsSummaryResponse}> {
    const resp = await fetch(`${this.baseUrl}/api/slots/add`, {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
    });
    const payload = (await resp.json().catch(() => ({}))) as {
      error?: {message?: string};
      slotId?: ApiSlotId;
      summary?: ApiSlotsSummaryResponse;
    };
    if (!resp.ok || !payload.slotId || !payload.summary) {
      throw new Error(payload.error?.message || 'Maksimal 10 slot API Key telah tercapai.');
    }
    return {slotId: payload.slotId, summary: payload.summary};
  }

  async refreshSecretManagerStatus(): Promise<{
    secretManager: SecretManagerHealthView;
    summary: ApiSlotsSummaryResponse;
  }> {
    const resp = await fetch(`${this.baseUrl}/api/slots/secret-manager-status`);
    const payload = (await resp.json().catch(() => ({}))) as {
      error?: {message?: string};
      secretManager?: SecretManagerHealthView;
      summary?: ApiSlotsSummaryResponse;
    };
    if (!resp.ok || !payload.secretManager || !payload.summary) {
      throw new Error(payload.error?.message || 'Gagal memeriksa status Google Secret Manager.');
    }
    return {secretManager: payload.secretManager, summary: payload.summary};
  }

  async updateFailoverPolicy(
    safeFailoverEnabled: boolean
  ): Promise<{summary: ApiSlotsSummaryResponse}> {
    const resp = await fetch(`${this.baseUrl}/api/slots/failover-policy`, {
      method: 'PUT',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({safeFailoverEnabled}),
    });
    const payload = (await resp.json().catch(() => ({}))) as {
      error?: {message?: string};
      summary?: ApiSlotsSummaryResponse;
    };
    if (!resp.ok || !payload.summary) {
      throw new Error(payload.error?.message || 'Gagal memperbarui kebijakan failover.');
    }
    return {summary: payload.summary};
  }

  async resetSlot(slotId: ApiSlotId): Promise<{slot: ApiSlotPublicView; summary: ApiSlotsSummaryResponse}> {
    const resp = await fetch(`${this.baseUrl}/api/slots/${encodeURIComponent(slotId)}`, {
      method: 'DELETE',
    });
    const payload = (await resp.json().catch(() => ({}))) as {
      error?: {message?: string};
      slot?: ApiSlotPublicView;
      summary?: ApiSlotsSummaryResponse;
    };
    if (!resp.ok || !payload.slot || !payload.summary) {
      throw new Error(payload.error?.message || `Gagal menghapus ${slotId}.`);
    }
    return {slot: payload.slot, summary: payload.summary};
  }

  async getBackendLogs(): Promise<PhysicalApiLogRecord[]> {
    try {
      const resp = await fetch(`${this.baseUrl}/api/logs`);
      if (!resp.ok) return [];
      const data = (await resp.json()) as {logs?: PhysicalApiLogRecord[]};
      return Array.isArray(data.logs) ? data.logs : [];
    } catch {
      return [];
    }
  }

  async resolvePlace(params: {
    query: string;
    expectedPrecision: OriginPrecisionClass;
    routeGroupId?: string;
  }): Promise<{place: CanonicalPlace; physicalRequests: number}> {
    let resp: Response;
    try {
      resp = await fetch(`${this.baseUrl}/api/maps/places-search`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          textQuery: params.query,
          routeGroupId: params.routeGroupId,
        }),
        signal: makeClientTimeoutSignal(this.requestTimeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : 'Network error during place resolution';
      throw classifyProviderError({
        message: msg,
        service: 'PLACES_API_NEW',
      });
    }

    const payload = (await resp.json().catch(() => ({}))) as {
      error?: {
        code?: string;
        service?: ProviderServiceHint;
        retryable?: boolean;
        pauseQueueImmediately?: boolean;
        message?: string;
        failoverSwitchedToSlotId?: ApiSlotId | null;
      };
      place?: {
        id: string;
        displayName?: string;
        formattedAddress?: string;
        lat: number;
        lng: number;
      };
    };

    if (!resp.ok) {
      throw classifyProviderError({
        httpStatus: resp.status,
        errorCode: payload.error?.code,
        message: payload.error?.message || `HTTP ${resp.status}`,
        service: payload.error?.service ?? 'PLACES_API_NEW',
        retryable: payload.error?.retryable,
        pauseBatchImmediately: payload.error?.pauseQueueImmediately,
        failoverSwitchedToSlotId: payload.error?.failoverSwitchedToSlotId ?? null,
      });
    }

    if (!payload.place) {
      throw new ProviderGatewayError({
        category: 'NO_ROUTE',
        retryable: false,
        pauseBatchImmediately: false,
        serviceHint: 'PLACES_API_NEW',
        message: `Lokasi "${params.query}" tidak ditemukan oleh Google Places API.`,
      });
    }

    const now = new Date().toISOString();
    return {
      place: {
        placeId: payload.place.id,
        displayName: payload.place.displayName || params.query,
        formattedAddress: payload.place.formattedAddress || params.query,
        lat: payload.place.lat,
        lng: payload.place.lng,
        precision: params.expectedPrecision,
        source: 'GOOGLE_PLACES_API',
        retrievedAt: now,
        expiresAt: computeCacheExpiryIso(now),
      },
      physicalRequests: 1,
    };
  }

  async computeRoutes(req: ComputeRoutesRequest): Promise<ComputeRoutesResponse> {
    let resp: Response;
    try {
      resp = await fetch(`${this.baseUrl}/api/maps/compute-routes`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          routeGroupId: req.routeGroupId,
          segmentId: req.segmentId,
          origin: {
            placeId: req.origin.placeId?.startsWith('ChIJ') ? req.origin.placeId : undefined,
            lat: req.origin.lat,
            lng: req.origin.lng,
          },
          destination: {
            placeId: req.destination.placeId?.startsWith('ChIJ') && !req.destination.placeId.includes('_Default')
              ? req.destination.placeId
              : undefined,
            lat: req.destination.lat,
            lng: req.destination.lng,
          },
          travelMode: req.travelMode,
          departureTimeIso:
            req.travelMode === 'TRANSIT' && req.departureProfile.representativeIsoTime
              ? req.departureProfile.representativeIsoTime
              : undefined,
        }),
        signal: makeClientTimeoutSignal(this.requestTimeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : 'Network error during computeRoutes';
      throw classifyProviderError({
        message: msg,
        service: 'ROUTES_API_V2',
      });
    }

    const payload = (await resp.json().catch(() => ({}))) as {
      error?: {
        code?: string;
        service?: ProviderServiceHint;
        retryable?: boolean;
        pauseQueueImmediately?: boolean;
        message?: string;
        failoverSwitchedToSlotId?: ApiSlotId | null;
      };
      routes?: Array<{
        distanceMeters?: number;
        duration?: string;
        legs?: Array<{
          distanceMeters?: number;
          duration?: string;
          steps?: Array<{
            distanceMeters?: number;
            staticDuration?: string;
            travelMode?: string;
            transitDetails?: {
              stopDetails?: {
                arrivalStop?: {name?: string};
                departureStop?: {name?: string};
              };
              transitLine?: {
                name?: string;
                nameShort?: string;
                agencies?: Array<{name?: string}>;
                vehicle?: {type?: string};
              };
            };
          }>;
        }>;
      }>;
    };

    if (!resp.ok) {
      throw classifyProviderError({
        httpStatus: resp.status,
        errorCode: payload.error?.code,
        message: payload.error?.message || `HTTP ${resp.status}`,
        service: payload.error?.service ?? 'ROUTES_API_V2',
        retryable: payload.error?.retryable,
        pauseBatchImmediately: payload.error?.pauseQueueImmediately,
        failoverSwitchedToSlotId: payload.error?.failoverSwitchedToSlotId ?? null,
      });
    }

    const routes = payload.routes || [];
    const candidates: RouteCandidateInput[] = routes.map((route, idx) => {
      const steps = route.legs?.flatMap((l) => l.steps || []) || [];
      let transitDist = 0;
      let walkDist = 0;
      let transitLegCount = 0;

      const observedSteps = steps.map((st) => {
        const tm = (st.travelMode || req.travelMode) as ProviderTravelMode;
        const d = typeof st.distanceMeters === 'number' ? st.distanceMeters : null;
        if (tm === 'TRANSIT') {
          transitLegCount += 1;
          if (d) transitDist += d;
        } else if (tm === 'WALK') {
          if (d) walkDist += d;
        }
        const td = st.transitDetails;
        return {
          travelMode: tm,
          vehicleType: td?.transitLine?.vehicle?.type,
          agencyName: td?.transitLine?.agencies?.map((a) => a.name).filter(Boolean).join(', '),
          lineName: td?.transitLine?.name,
          lineShortName: td?.transitLine?.nameShort,
          departureStop: td?.stopDetails?.departureStop?.name,
          arrivalStop: td?.stopDetails?.arrivalStop?.name,
          distanceMeters: d,
        };
      });

      const totalDist =
        typeof route.distanceMeters === 'number' && route.distanceMeters > 0
          ? route.distanceMeters
          : null;

      return {
        candidateId: `cand_api_${idx + 1}`,
        providerTravelMode: req.travelMode,
        totalDistanceMeters: totalDist,
        transitDistanceMeters: req.travelMode === 'TRANSIT' ? transitDist : 0,
        walkingDistanceMeters: req.travelMode === 'WALK' ? totalDist : walkDist,
        durationSeconds: parseDurationSeconds(route.duration),
        transferCount: Math.max(0, transitLegCount - 1),
        observedSteps,
      };
    });

    return {
      candidates,
      physicalRequests: 1,
      billableElements: 1,
    };
  }

  async computeMatrix(req: ComputeMatrixRequest): Promise<ComputeMatrixResponse> {
    let resp: Response;
    try {
      resp = await fetch(`${this.baseUrl}/api/maps/compute-matrix`, {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          origins: req.origins.map((o) => ({lat: o.lat, lng: o.lng})),
          destination: {lat: req.destination.lat, lng: req.destination.lng},
          travelMode: req.travelMode,
        }),
        signal: makeClientTimeoutSignal(this.requestTimeoutMs),
      });
    } catch (err) {
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : 'Network error during computeMatrix';
      throw classifyProviderError({
        message: msg,
        service: 'ROUTE_MATRIX_V2',
      });
    }

    const payload = (await resp.json().catch(() => ({}))) as {
      error?: {
        code?: string;
        service?: ProviderServiceHint;
        retryable?: boolean;
        pauseQueueImmediately?: boolean;
        message?: string;
        failoverSwitchedToSlotId?: ApiSlotId | null;
      };
      elements?: Array<{
        originIndex: number;
        distanceMeters?: number;
        duration?: string;
        condition?: string;
      }>;
    };

    if (!resp.ok) {
      throw classifyProviderError({
        httpStatus: resp.status,
        errorCode: payload.error?.code,
        message: payload.error?.message || `HTTP ${resp.status}`,
        service: payload.error?.service ?? 'ROUTE_MATRIX_V2',
        retryable: payload.error?.retryable,
        pauseBatchImmediately: payload.error?.pauseQueueImmediately,
        failoverSwitchedToSlotId: payload.error?.failoverSwitchedToSlotId ?? null,
      });
    }

    const elements = (payload.elements || []).map((el) => ({
      originIndex: el.originIndex,
      distanceMeters: typeof el.distanceMeters === 'number' ? el.distanceMeters : null,
      durationSeconds: parseDurationSeconds(el.duration),
      condition: el.condition || 'ROUTE_NOT_FOUND',
    }));

    return {
      elements,
      physicalRequests: 1,
      billableElements: req.origins.length,
    };
  }
}

// ============================================================================
// DETERMINISTIC MOCK MAPS GATEWAY (0 External API Calls — Dry-Run & Tests)
// ============================================================================

const KNOWN_JABODETABEK_ANCHORS: Array<{
  keywords: string[];
  displayName: string;
  formattedAddress: string;
  lat: number;
  lng: number;
  baseRoadMetersToTrisakti: number;
}> = [
  {
    keywords: ['grogol', 'tomang', 'tanjung duren'],
    displayName: 'Grogol Petamburan, Jakarta Barat',
    formattedAddress: 'Grogol Petamburan, Kota Jakarta Barat, DKI Jakarta',
    lat: -6.165,
    lng: 106.785,
    baseRoadMetersToTrisakti: 1950,
  },
  {
    keywords: ['tegal alur', 'kalideres', 'prepedan', 'pegadungan', 'semenan', 'kamal'],
    displayName: 'Kelurahan Tegal Alur, Kalideres, Jakarta Barat',
    formattedAddress: 'Kelurahan Tegal Alur, Kecamatan Kalideres, Jakarta Barat, DKI Jakarta',
    lat: -6.1182,
    lng: 106.7165,
    baseRoadMetersToTrisakti: 13800,
  },
  {
    keywords: ['cengkareng', 'kapuk', 'kedaung kali angke', 'rawa buaya'],
    displayName: 'Cengkareng, Jakarta Barat',
    formattedAddress: 'Kecamatan Cengkareng, Kota Jakarta Barat, DKI Jakarta',
    lat: -6.1489,
    lng: 106.7358,
    baseRoadMetersToTrisakti: 9800,
  },
  {
    keywords: ['kembangan', 'meruya', 'joglo', 'kebon jeruk', 'palmerah', 'kemanggisan'],
    displayName: 'Kembangan / Kebon Jeruk, Jakarta Barat',
    formattedAddress: 'Kota Jakarta Barat, DKI Jakarta',
    lat: -6.1912,
    lng: 106.7589,
    baseRoadMetersToTrisakti: 6900,
  },
  {
    keywords: ['sudirman', 'senayan', 'bendungan hilir', 'tanah abang'],
    displayName: 'Kawasan Sudirman / Tanah Abang, Jakarta Pusat',
    formattedAddress: 'Tanah Abang, Kota Jakarta Pusat, DKI Jakarta',
    lat: -6.208,
    lng: 106.821,
    baseRoadMetersToTrisakti: 7600,
  },
  {
    keywords: ['kebayoran baru', 'blok m', 'senopati', 'pondok indah'],
    displayName: 'Kebayoran Baru, Jakarta Selatan',
    formattedAddress: 'Kebayoran Baru, Kota Jakarta Selatan, DKI Jakarta',
    lat: -6.244,
    lng: 106.798,
    baseRoadMetersToTrisakti: 11800,
  },
  {
    keywords: ['tebet', 'pancoran', 'pasar minggu', 'jagakarsa', 'cilandak', 'mampang', 'setiabudi'],
    displayName: 'Tebet / Pasar Minggu, Jakarta Selatan',
    formattedAddress: 'Jakarta Selatan, DKI Jakarta',
    lat: -6.256,
    lng: 106.845,
    baseRoadMetersToTrisakti: 15200,
  },
  {
    keywords: ['beji', 'margonda', 'pancoran mas', 'sukmajaya', 'kota depok', 'depok'],
    displayName: 'Margonda / Beji, Kota Depok',
    formattedAddress: 'Beji, Kota Depok, Jawa Barat',
    lat: -6.372,
    lng: 106.832,
    baseRoadMetersToTrisakti: 28400,
  },
  {
    keywords: ['cibinong', 'bojong gede', 'kabupaten bogor'],
    displayName: 'Cibinong, Kabupaten Bogor',
    formattedAddress: 'Cibinong, Kabupaten Bogor, Jawa Barat',
    lat: -6.482,
    lng: 106.854,
    baseRoadMetersToTrisakti: 44600,
  },
  {
    keywords: ['ciawi', 'cisarua', 'jonggol', 'cariu', 'sukamakmur'],
    displayName: 'Cisarua / Jonggol, Kabupaten Bogor',
    formattedAddress: 'Kabupaten Bogor, Jawa Barat',
    lat: -6.651,
    lng: 106.942,
    baseRoadMetersToTrisakti: 61500,
  },
  {
    keywords: ['kota bogor', 'bogor tengah', 'bogor barat', 'stasiun bogor'],
    displayName: 'Bogor Tengah, Kota Bogor',
    formattedAddress: 'Bogor Tengah, Kota Bogor, Jawa Barat',
    lat: -6.595,
    lng: 106.79,
    baseRoadMetersToTrisakti: 55200,
  },
  {
    keywords: ['bekasi timur', 'aren jaya', 'margahayu', 'duren jaya'],
    displayName: 'Bekasi Timur, Kota Bekasi',
    formattedAddress: 'Kecamatan Bekasi Timur, Kota Bekasi, Jawa Barat',
    lat: -6.2324,
    lng: 107.0114,
    baseRoadMetersToTrisakti: 27800,
  },
  {
    keywords: ['bekasi barat', 'bekasi selatan', 'kota bekasi', 'bekasi'],
    displayName: 'Bekasi Barat, Kota Bekasi',
    formattedAddress: 'Bekasi Barat, Kota Bekasi, Jawa Barat',
    lat: -6.235,
    lng: 106.976,
    baseRoadMetersToTrisakti: 24900,
  },
  {
    keywords: ['cikarang', 'tambun', 'kabupaten bekasi'],
    displayName: 'Cikarang, Kabupaten Bekasi',
    formattedAddress: 'Cikarang, Kabupaten Bekasi, Jawa Barat',
    lat: -6.286,
    lng: 107.152,
    baseRoadMetersToTrisakti: 48200,
  },
  {
    keywords: ['serpong', 'bsd', 'bintaro', 'ciputat', 'tangerang selatan'],
    displayName: 'Serpong / BSD, Kota Tangerang Selatan',
    formattedAddress: 'Serpong, Kota Tangerang Selatan, Banten',
    lat: -6.302,
    lng: 106.664,
    baseRoadMetersToTrisakti: 26300,
  },
  {
    keywords: ['kota tangerang', 'karawaci', 'cipondoh', 'ciledug', 'tangerang'],
    displayName: 'Karawaci / Kota Tangerang, Banten',
    formattedAddress: 'Kota Tangerang, Banten',
    lat: -6.178,
    lng: 106.631,
    baseRoadMetersToTrisakti: 21400,
  },
  {
    keywords: ['kelapa gading', 'pluit', 'jakarta utara', 'tanjung priok', 'sunter'],
    displayName: 'Kelapa Gading, Jakarta Utara',
    formattedAddress: 'Kelapa Gading, Kota Jakarta Utara, DKI Jakarta',
    lat: -6.157,
    lng: 106.905,
    baseRoadMetersToTrisakti: 14700,
  },
  {
    keywords: ['rawamangun', 'cakung', 'cibubur', 'cipayung', 'duren sawit', 'kramat jati', 'jakarta timur'],
    displayName: 'Rawamangun, Jakarta Timur',
    formattedAddress: 'Pulo Gadung, Kota Jakarta Timur, DKI Jakarta',
    lat: -6.197,
    lng: 106.889,
    baseRoadMetersToTrisakti: 14100,
  },
];

function deterministicHashInt(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return Math.abs(h >>> 0);
}

export interface MockGatewayOptions {
  /** Force an error on the N-th computeRoutes call (1-based) to test pause/resume/backoff */
  injectErrorOnCall?: {
    callNumber: number;
    category: ProviderErrorCategory;
    message?: string;
    clearAfterTrigger?: boolean;
  };
  /** Simulate generic BUS without TransJakarta agency evidence (tests strict verification) */
  forceUnverifiedTransitEvidence?: boolean;
  /** Simulate only 1 candidate returned (tests honest single-candidate disclaimer) */
  forceSingleCandidateOnly?: boolean;
  /** Simulate an unverified transfer hub in multimodal tests */
  forceUnverifiedTransfer?: boolean;
  /** Simulate missing segment distance in multimodal tests */
  forceIncompleteMultimodalSegmentIndex?: number;
  /** Artificial delay in ms (default 0 for instant tests) */
  delayMs?: number;
}

export class MockMapsGateway implements RouteProviderGateway {
  public readonly mode = 'MOCK' as const;
  public placeLookupCount = 0;
  public computeRoutesCallCount = 0;
  public computeMatrixCallCount = 0;
  public options: MockGatewayOptions;

  constructor(options: MockGatewayOptions = {}) {
    this.options = {...options};
  }

  private async maybeDelay(): Promise<void> {
    if (this.options.delayMs && this.options.delayMs > 0) {
      await new Promise((r) => setTimeout(r, this.options.delayMs));
    }
  }

  async healthCheck(): Promise<ProviderHealthStatus> {
    return {
      mode: 'MOCK',
      proxyConfigured: false,
      projectLabel: 'Simulasi Dry-Run (0 API Call)',
      checkedAt: new Date().toISOString(),
      message: 'Mode simulasi deterministik aktif — 0 permintaan ke Google Maps Platform.',
    };
  }

  async resolvePlace(params: {
    query: string;
    expectedPrecision: OriginPrecisionClass;
  }): Promise<{place: CanonicalPlace; physicalRequests: number}> {
    await this.maybeDelay();
    this.placeLookupCount += 1;

    const qLower = params.query.toLowerCase();
    let matched: (typeof KNOWN_JABODETABEK_ANCHORS)[number] | undefined;
    let bestKeywordLen = -1;
    for (const anchor of KNOWN_JABODETABEK_ANCHORS) {
      for (const kw of anchor.keywords) {
        if (qLower.includes(kw) && kw.length > bestKeywordLen) {
          bestKeywordLen = kw.length;
          matched = anchor;
        }
      }
    }
    const hash = deterministicHashInt(qLower);
    const now = new Date().toISOString();

    const lat = matched ? matched.lat : -6.22 - ((hash % 200) / 1000);
    const lng = matched ? matched.lng : 106.72 + (((hash >> 4) % 240) / 1000);

    return {
      place: {
        placeId: `mock_plc_${hash.toString(16)}`,
        displayName: matched ? matched.displayName : params.query,
        formattedAddress: matched ? matched.formattedAddress : `${params.query}, Indonesia`,
        lat,
        lng,
        precision: params.expectedPrecision,
        source: 'DRY_RUN_MOCK',
        retrievedAt: now,
        expiresAt: computeCacheExpiryIso(now),
      },
      physicalRequests: 0,
    };
  }

  private estimateBaseMeters(origin: CanonicalPlace, destination: CanonicalPlace): number {
    const destIsTrisakti =
      destination.placeId === DEFAULT_TRISAKTI_DESTINATION.placeId ||
      destination.displayName.toLowerCase().includes('trisakti');
    if (destIsTrisakti) {
      const labelLower = `${origin.displayName} ${origin.formattedAddress}`.toLowerCase();
      const matched = KNOWN_JABODETABEK_ANCHORS.find((a) =>
        a.keywords.some((kw) => labelLower.includes(kw))
      );
      if (matched) return matched.baseRoadMetersToTrisakti;
    }
    const geo = computeGeodesicMeters(origin.lat, origin.lng, destination.lat, destination.lng);
    const rough = Math.round(geo * 1.24);
    return Math.max(450, Math.min(85000, rough));
  }

  async computeRoutes(req: ComputeRoutesRequest): Promise<ComputeRoutesResponse> {
    await this.maybeDelay();
    this.computeRoutesCallCount += 1;

    if (
      this.options.injectErrorOnCall &&
      this.computeRoutesCallCount === this.options.injectErrorOnCall.callNumber
    ) {
      const errSpec = this.options.injectErrorOnCall;
      if (errSpec.clearAfterTrigger) {
        this.options.injectErrorOnCall = undefined;
      }
      throw new ProviderGatewayError({
        category: errSpec.category,
        message: errSpec.message || `Simulated ${errSpec.category} error on call #${this.computeRoutesCallCount}`,
      });
    }

    const baseMeters = this.estimateBaseMeters(req.origin, req.destination);

    if (req.travelMode === 'TRANSIT') {
      const candidates = this.buildMockTransitCandidates(req, baseMeters);
      return {
        candidates: this.options.forceSingleCandidateOnly ? candidates.slice(0, 1) : candidates,
        physicalRequests: 0,
        billableElements: 0,
      };
    }

    // Road / Walk / Two-wheeler: provide 2 realistic candidates where:
    // Candidate 1 is FASTER (toll/arterial) but LONGER distance
    // Candidate 2 is SLOWER but SHORTER network distance -> Respondent-First Distance-Second MUST choose Candidate 2!
    const modeFactor =
      req.travelMode === 'TWO_WHEELER'
        ? 0.94
        : req.travelMode === 'WALK'
          ? 0.88
          : req.travelMode === 'BICYCLE'
            ? 0.91
            : 1.0;

    const shorterDist = Math.round(baseMeters * modeFactor);
    const fasterLongerDist = Math.round(shorterDist * 1.18 + 900);

    const speedMps =
      req.travelMode === 'WALK'
        ? 1.3
        : req.travelMode === 'BICYCLE'
          ? 4.2
          : req.travelMode === 'TWO_WHEELER'
            ? 8.5
            : 9.2;

    const candFasterLonger: RouteCandidateInput = {
      candidateId: 'cand_faster_toll',
      providerTravelMode: req.travelMode,
      totalDistanceMeters: fasterLongerDist,
      transitDistanceMeters: 0,
      walkingDistanceMeters: req.travelMode === 'WALK' ? fasterLongerDist : 0,
      durationSeconds: Math.round(fasterLongerDist / (speedMps * 1.38)),
      transferCount: 0,
      observedSteps: [{travelMode: req.travelMode, distanceMeters: fasterLongerDist}],
    };

    const candShorterNetwork: RouteCandidateInput = {
      candidateId: 'cand_shorter_network',
      providerTravelMode: req.travelMode,
      totalDistanceMeters: shorterDist,
      transitDistanceMeters: 0,
      walkingDistanceMeters: req.travelMode === 'WALK' ? shorterDist : 0,
      durationSeconds: Math.round(shorterDist / (speedMps * 0.95)),
      transferCount: 0,
      observedSteps: [{travelMode: req.travelMode, distanceMeters: shorterDist}],
    };

    const all = [candFasterLonger, candShorterNetwork];
    return {
      candidates: this.options.forceSingleCandidateOnly ? [candShorterNetwork] : all,
      physicalRequests: 0,
      billableElements: 0,
    };
  }

  private buildMockTransitCandidates(
    req: ComputeRoutesRequest,
    baseMeters: number
  ): RouteCandidateInput[] {
    if (this.options.forceUnverifiedTransitEvidence) {
      return [
        {
          candidateId: 'cand_unverified_generic_bus',
          providerTravelMode: 'TRANSIT',
          totalDistanceMeters: Math.round(baseMeters * 1.06),
          transitDistanceMeters: Math.round(baseMeters * 0.96),
          walkingDistanceMeters: Math.round(baseMeters * 0.1),
          durationSeconds: 3200,
          transferCount: 0,
          observedSteps: [
            {travelMode: 'WALK', distanceMeters: Math.round(baseMeters * 0.1)},
            {
              travelMode: 'TRANSIT',
              vehicleType: 'BUS',
              agencyName: 'Local Bus Operator',
              lineName: 'Reguler Route',
              distanceMeters: Math.round(baseMeters * 0.96),
            },
          ],
        },
      ];
    }

    // For generic TRANSIT_GENERIC, inspect region transit availability so non-KRL areas
    // (like remote Kabupaten Bogor) do NOT fabricate KRL!
    if (req.expectedCanonicalModeId === 'TRANSIT_GENERIC') {
      const available = getAvailableTransitServicesForRegion({
        kecamatan: req.regionHint?.kecamatan || '',
        kotaKabupaten: req.regionHint?.kotaKabupaten || req.origin.formattedAddress,
      });

      return available.map((item, idx) => {
        const dist = Math.round(baseMeters * (1.04 + idx * 0.09));
        const walk = Math.min(1100, Math.round(dist * 0.07));
        const transitDist = dist - walk;
        return {
          candidateId: `cand_inferred_${item.service.serviceId}`,
          providerTravelMode: 'TRANSIT',
          totalDistanceMeters: dist,
          transitDistanceMeters: transitDist,
          walkingDistanceMeters: walk,
          durationSeconds: Math.round(dist / 6.5) + 600,
          transferCount: idx,
          observedSteps: [
            {travelMode: 'WALK', distanceMeters: walk},
            {
              travelMode: 'TRANSIT',
              vehicleType: item.service.providerVehicleClasses[0],
              agencyName: item.service.operator,
              lineName: item.service.name,
              departureStop: `Stasiun/Halte ${req.origin.displayName}`,
              arrivalStop: 'Grogol / Trisakti',
              distanceMeters: transitDist,
            },
          ],
        };
      });
    }

    const svc = getTransitServiceByCanonicalMode(req.expectedCanonicalModeId);
    const agencyName = svc?.operator || 'Operator Transit';
    const lineName = svc?.name || req.expectedCanonicalModeId;
    const vehicleType = svc?.providerVehicleClasses[0] || 'BUS';

    const distShort = Math.round(baseMeters * 1.05);
    const walkShort = Math.min(950, Math.round(distShort * 0.06));
    const distAlt = Math.round(baseMeters * 1.19 + 1100);
    const walkAlt = Math.min(1300, Math.round(distAlt * 0.07));

    return [
      {
        candidateId: `cand_${req.expectedCanonicalModeId.toLowerCase()}_alt`,
        providerTravelMode: 'TRANSIT',
        totalDistanceMeters: distAlt,
        transitDistanceMeters: distAlt - walkAlt,
        walkingDistanceMeters: walkAlt,
        durationSeconds: Math.round(distAlt / 7.8) + 420, // Faster duration
        transferCount: 1,
        observedSteps: [
          {travelMode: 'WALK', distanceMeters: walkAlt},
          {
            travelMode: 'TRANSIT',
            vehicleType,
            agencyName,
            lineName: `${lineName} Ekspres`,
            departureStop: `Halte/Stasiun ${req.origin.displayName}`,
            arrivalStop: 'Halte Grogol 1',
            distanceMeters: distAlt - walkAlt,
          },
        ],
      },
      {
        candidateId: `cand_${req.expectedCanonicalModeId.toLowerCase()}_shortest`,
        providerTravelMode: 'TRANSIT',
        totalDistanceMeters: distShort,
        transitDistanceMeters: distShort - walkShort,
        walkingDistanceMeters: walkShort,
        durationSeconds: Math.round(distShort / 6.2) + 540, // Slightly slower but SHORTER distance
        transferCount: 0,
        observedSteps: [
          {travelMode: 'WALK', distanceMeters: walkShort},
          {
            travelMode: 'TRANSIT',
            vehicleType,
            agencyName,
            lineName,
            departureStop: `Halte/Stasiun ${req.origin.displayName}`,
            arrivalStop: 'Stasiun/Halte Grogol',
            distanceMeters: distShort - walkShort,
          },
        ],
      },
    ];
  }

  async computeMatrix(req: ComputeMatrixRequest): Promise<ComputeMatrixResponse> {
    await this.maybeDelay();
    this.computeMatrixCallCount += 1;
    const elements = req.origins.map((origin, idx) => {
      const dist = Math.round(
        this.estimateBaseMeters(origin, req.destination) * (req.travelMode === 'TWO_WHEELER' ? 0.94 : 1.0)
      );
      return {
        originIndex: idx,
        distanceMeters: dist,
        durationSeconds: Math.round(dist / 8.5),
        condition: 'ROUTE_EXISTS',
      };
    });
    return {
      elements,
      physicalRequests: 0,
      billableElements: 0,
    };
  }
}

// ============================================================================
// MULTIMODAL SEQUENTIAL SEGMENT EXECUTION HELPER
// ============================================================================

interface CanonicalTransferAnchor {
  hubName: string;
  place: CanonicalPlace;
}

interface OriginAccessStationSpec {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  modes: CanonicalModeId[];
}

/**
 * Curated Jabodetabek origin-side public transport access hubs (stations / haltes / terminals)
 * used strictly when a respondent's ACCESS_FEEDER segment feeds a public transport MAIN_MODE leg.
 */
const JABODETABEK_ACCESS_HUBS: OriginAccessStationSpec[] = [
  // KRL Commuter Line access stations
  {id: 'krl_bogor', name: 'Stasiun KRL Bogor', address: 'Jl. Nyi Raja Permas, Kota Bogor', lat: -6.5955, lng: 106.7906, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC']},
  {id: 'krl_bojong_gede', name: 'Stasiun KRL Bojong Gede', address: 'Bojong Gede, Kabupaten Bogor', lat: -6.4932, lng: 106.7949, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC']},
  {id: 'krl_depok_baru', name: 'Stasiun KRL Depok Baru', address: 'Jl. Stasiun Depok Baru, Pancoran Mas, Kota Depok', lat: -6.3910, lng: 106.8217, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC']},
  {id: 'krl_ui', name: 'Stasiun KRL Universitas Indonesia', address: 'Beji, Kota Depok', lat: -6.3606, lng: 106.8318, modes: ['KRL_COMMUTER', 'RAIL_GENERIC']},
  {id: 'krl_pasar_minggu', name: 'Stasiun KRL Pasar Minggu', address: 'Pasar Minggu, Jakarta Selatan', lat: -6.2844, lng: 106.8444, modes: ['KRL_COMMUTER', 'RAIL_GENERIC']},
  {id: 'krl_bekasi_timur', name: 'Stasiun KRL Bekasi Timur', address: 'Bekasi Timur, Kota Bekasi', lat: -6.2452, lng: 107.0191, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC']},
  {id: 'krl_bekasi', name: 'Stasiun KRL Bekasi', address: 'Jl. Ir. H. Juanda, Bekasi Selatan, Kota Bekasi', lat: -6.2362, lng: 106.9994, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC']},
  {id: 'krl_cakung', name: 'Stasiun KRL Cakung', address: 'Cakung, Jakarta Timur', lat: -6.2194, lng: 106.9522, modes: ['KRL_COMMUTER', 'RAIL_GENERIC']},
  {id: 'krl_rawa_buntu', name: 'Stasiun KRL Rawa Buntu (BSD)', address: 'Serpong, Kota Tangerang Selatan', lat: -6.3144, lng: 106.6762, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC']},
  {id: 'krl_sudimara', name: 'Stasiun KRL Sudimara (Ciputat/Bintaro)', address: 'Ciputat, Kota Tangerang Selatan', lat: -6.2969, lng: 106.7128, modes: ['KRL_COMMUTER', 'RAIL_GENERIC']},
  {id: 'krl_tangerang', name: 'Stasiun KRL Tangerang', address: 'Sukarasa, Kota Tangerang', lat: -6.1766, lng: 106.6327, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC']},
  {id: 'krl_poris', name: 'Stasiun KRL Poris', address: 'Batuceper, Kota Tangerang', lat: -6.1704, lng: 106.6808, modes: ['KRL_COMMUTER', 'RAIL_GENERIC']},
  {id: 'krl_kalideres', name: 'Stasiun KRL Kalideres', address: 'Kalideres, Jakarta Barat', lat: -6.1653, lng: 106.7042, modes: ['KRL_COMMUTER', 'RAIL_GENERIC']},
  {id: 'krl_taman_kota', name: 'Stasiun KRL Taman Kota', address: 'Kembangan / Cengkareng, Jakarta Barat', lat: -6.1578, lng: 106.7564, modes: ['KRL_COMMUTER', 'RAIL_GENERIC']},
  {id: 'krl_tanjung_priok', name: 'Stasiun KRL Tanjung Priok', address: 'Tanjung Priok, Jakarta Utara', lat: -6.1107, lng: 106.8814, modes: ['KRL_COMMUTER', 'RAIL_GENERIC']},
  {id: 'krl_manggarai', name: 'Stasiun KRL Manggarai', address: 'Tebet, Jakarta Selatan', lat: -6.2099, lng: 106.8502, modes: ['KRL_COMMUTER', 'RAIL_GENERIC']},

  // MRT Jakarta access stations
  {id: 'mrt_lebak_bulus', name: 'Stasiun MRT Lebak Bulus Grab', address: 'Cilandak, Jakarta Selatan', lat: -6.2894, lng: 106.7749, modes: ['MRT_JAKARTA', 'RAIL_GENERIC']},
  {id: 'mrt_fatmawati', name: 'Stasiun MRT Fatmawati Indomaret', address: 'Cilandak, Jakarta Selatan', lat: -6.2925, lng: 106.7926, modes: ['MRT_JAKARTA']},
  {id: 'mrt_blok_m', name: 'Stasiun MRT Blok M BCA', address: 'Kebayoran Baru, Jakarta Selatan', lat: -6.2444, lng: 106.7981, modes: ['MRT_JAKARTA']},
  {id: 'mrt_senayan', name: 'Stasiun MRT Senayan Mastercard', address: 'Kebayoran Baru, Jakarta Selatan', lat: -6.2266, lng: 106.8025, modes: ['MRT_JAKARTA']},

  // LRT Jabodebek & LRT Jakarta access stations
  {id: 'lrt_jb_harjamukti', name: 'Stasiun LRT Jabodebek Harjamukti (Cibubur)', address: 'Cimanggis, Kota Depok', lat: -6.3736, lng: 106.8950, modes: ['LRT_JABODEBEK']},
  {id: 'lrt_jb_jatimulya', name: 'Stasiun LRT Jabodebek Jatimulya (Bekasi Timur)', address: 'Tambun Selatan, Bekasi', lat: -6.2597, lng: 107.0189, modes: ['LRT_JABODEBEK']},
  {id: 'lrt_jb_bekasi_barat', name: 'Stasiun LRT Jabodebek Bekasi Barat', address: 'Bekasi Selatan, Kota Bekasi', lat: -6.2535, lng: 106.9904, modes: ['LRT_JABODEBEK']},
  {id: 'lrt_jb_cawang', name: 'Stasiun LRT Jabodebek Cawang', address: 'Kramat Jati, Jakarta Timur', lat: -6.2459, lng: 106.8712, modes: ['LRT_JABODEBEK']},
  {id: 'lrt_jkt_pegangsaan_dua', name: 'Stasiun LRT Jakarta Pegangsaan Dua', address: 'Kelapa Gading, Jakarta Utara', lat: -6.1656, lng: 106.9143, modes: ['LRT_JAKARTA']},
  {id: 'lrt_jkt_velodrome', name: 'Stasiun LRT Jakarta Velodrome', address: 'Pulo Gadung, Jakarta Timur', lat: -6.1927, lng: 106.8902, modes: ['LRT_JAKARTA']},

  // TransJakarta / BRT & Bus access haltes
  {id: 'tj_kalideres', name: 'Halte TransJakarta Kalideres', address: 'Jl. Daan Mogot, Kalideres, Jakarta Barat', lat: -6.1544, lng: 106.7056, modes: ['TRANSJAKARTA', 'BUS_UMUM', 'BUS_ANTARKOTA', 'TRANSIT_GENERIC']},
  {id: 'tj_rawa_buaya', name: 'Halte TransJakarta Rawa Buaya', address: 'Cengkareng, Jakarta Barat', lat: -6.1537, lng: 106.7279, modes: ['TRANSJAKARTA', 'BUS_UMUM']},
  {id: 'tj_puri_beta', name: 'Halte TransJakarta Puri Beta (Ciledug)', address: 'Larangan, Kota Tangerang', lat: -6.2292, lng: 106.7165, modes: ['TRANSJAKARTA', 'BUS_UMUM']},
  {id: 'tj_lebak_bulus', name: 'Halte TransJakarta Lebak Bulus', address: 'Cilandak, Jakarta Selatan', lat: -6.2896, lng: 106.7743, modes: ['TRANSJAKARTA', 'BUS_UMUM', 'TRANSIT_GENERIC']},
  {id: 'tj_blok_m', name: 'Terminal / Halte TransJakarta Blok M', address: 'Kebayoran Baru, Jakarta Selatan', lat: -6.2433, lng: 106.7997, modes: ['TRANSJAKARTA', 'BUS_UMUM']},
  {id: 'tj_depok_margonda', name: 'Halte TransJakarta / Terminal Depok Margonda', address: 'Pancoran Mas, Kota Depok', lat: -6.3924, lng: 106.8235, modes: ['TRANSJAKARTA', 'BUS_UMUM', 'BUS_ANTARKOTA']},
  {id: 'tj_bekasi_barat', name: 'Halte TransJakarta / Pool Bus Bekasi Barat', address: 'Bekasi Selatan, Kota Bekasi', lat: -6.2489, lng: 106.9922, modes: ['TRANSJAKARTA', 'BUS_UMUM', 'BUS_ANTARKOTA']},
  {id: 'tj_rawamangun', name: 'Halte TransJakarta Pemuda Rawamangun', address: 'Pulo Gadung, Jakarta Timur', lat: -6.1931, lng: 106.8890, modes: ['TRANSJAKARTA', 'BUS_UMUM']},
  {id: 'tj_kampung_rambutan', name: 'Terminal / Halte TransJakarta Kampung Rambutan', address: 'Ciracas, Jakarta Timur', lat: -6.3095, lng: 106.8824, modes: ['TRANSJAKARTA', 'BUS_UMUM', 'BUS_ANTARKOTA']},
  {id: 'tj_kelapa_gading', name: 'Halte TransJakarta Sunter Kelapa Gading', address: 'Kelapa Gading, Jakarta Utara', lat: -6.1536, lng: 106.8920, modes: ['TRANSJAKARTA', 'BUS_UMUM']},
  {id: 'tj_cawang', name: 'Halte TransJakarta Cawang Sentral', address: 'Jatinegara / Kramat Jati, Jakarta Timur', lat: -6.2504, lng: 106.8732, modes: ['TRANSJAKARTA', 'BUS_UMUM']},
  {id: 'tj_pluit', name: 'Halte TransJakarta Pluit', address: 'Penjaringan, Jakarta Utara', lat: -6.1157, lng: 106.7905, modes: ['TRANSJAKARTA', 'BUS_UMUM']},
  {id: 'tj_bsd_serpong', name: 'Halte TransJakarta / Terminal Intermoda BSD', address: 'Serpong, Kota Tangerang Selatan', lat: -6.3016, lng: 106.6435, modes: ['TRANSJAKARTA', 'BUS_UMUM', 'BUS_ANTARKOTA']},
  {id: 'tj_tanjung_duren', name: 'Halte TransJakarta Tanjung Duren', address: 'Grogol Petamburan, Jakarta Barat', lat: -6.1765, lng: 106.7864, modes: ['TRANSJAKARTA', 'BUS_UMUM']},
  {id: 'tj_slipi_kemanggisan', name: 'Halte TransJakarta Slipi Kemanggisan', address: 'Palmerah, Jakarta Barat', lat: -6.1912, lng: 106.7975, modes: ['TRANSJAKARTA', 'BUS_UMUM']},
  {id: 'tj_harmoni', name: 'Halte TransJakarta Harmoni', address: 'Gambir, Jakarta Pusat', lat: -6.1670, lng: 106.8202, modes: ['TRANSJAKARTA', 'BUS_UMUM']},
  {id: 'tj_tanah_abang', name: 'Halte TransJakarta / Explorer Tanah Abang', address: 'Tanah Abang, Jakarta Pusat', lat: -6.1856, lng: 106.8112, modes: ['TRANSJAKARTA', 'BUS_UMUM']},
  {id: 'tj_pasar_minggu', name: 'Halte TransJakarta / Terminal Pasar Minggu', address: 'Pasar Minggu, Jakarta Selatan', lat: -6.2839, lng: 106.8421, modes: ['TRANSJAKARTA', 'BUS_UMUM']},
];

function selectNearestOriginAccessHub(params: {
  origin: CanonicalPlace;
  destination: CanonicalPlace;
  targetTransitModeId: CanonicalModeId;
  nowIso: string;
  expIso: string;
}): CanonicalTransferAnchor | null {
  const {origin, destination, targetTransitModeId, nowIso, expIso} = params;
  const candidates = JABODETABEK_ACCESS_HUBS.filter((h) => h.modes.includes(targetTransitModeId));
  if (candidates.length === 0) return null;

  const originToDest = computeGeodesicMeters(origin.lat, origin.lng, destination.lat, destination.lng);

  let best: {spec: OriginAccessStationSpec; distFromOrigin: number} | null = null;
  for (const spec of candidates) {
    const distFromOrigin = computeGeodesicMeters(origin.lat, origin.lng, spec.lat, spec.lng);
    const distToDest = computeGeodesicMeters(spec.lat, spec.lng, destination.lat, destination.lng);
    // Avoid zero-distance self-loop (<= 200m from origin) and avoid jumping directly onto Trisakti (<= 250m from destination)
    if (distFromOrigin <= 200 || distToDest <= 250) {
      continue;
    }
    // An access feeder hub should be reasonably near the origin (<= 15 km) and not farther from origin than destination+3km
    if (distFromOrigin > 15_000) {
      continue;
    }
    if (originToDest > 3_000 && distFromOrigin > originToDest * 0.85) {
      continue;
    }
    if (!best || distFromOrigin < best.distFromOrigin) {
      best = {spec, distFromOrigin};
    }
  }

  if (!best) return null;
  return {
    hubName: best.spec.name,
    place: {
      placeId: `hub_access_${best.spec.id}`,
      displayName: best.spec.name,
      formattedAddress: best.spec.address,
      lat: best.spec.lat,
      lng: best.spec.lng,
      precision: 'PLACE_SPECIFIC',
      source: 'ADMIN_REGISTRY_PENDING_API',
      retrievedAt: nowIso,
      expiresAt: expIso,
    },
  };
}

function selectVerifiedTransferHubForPair(
  fromSeg: ModeSegmentPlan,
  toSeg: ModeSegmentPlan,
  currentOrigin: CanonicalPlace,
  destination: CanonicalPlace,
  forceUnverified = false
): CanonicalTransferAnchor | null {
  if (forceUnverified) {
    return null;
  }
  const pair = `${fromSeg.canonicalModeId}->${toSeg.canonicalModeId}`;
  const now = new Date().toISOString();
  const exp = computeCacheExpiryIso(now);

  // 1. ACCESS_FEEDER -> PUBLIC TRANSIT: pick an origin-side station/halte near the respondent's origin
  // (NEVER jump straight to Halte Grogol at the destination for a first-mile feeder leg!)
  if (fromSeg.segmentRole === 'ACCESS_FEEDER' && toSeg.isTransit) {
    const originAccessHub = selectNearestOriginAccessHub({
      origin: currentOrigin,
      destination,
      targetTransitModeId: toSeg.canonicalModeId,
      nowIso: now,
      expIso: exp,
    });
    if (originAccessHub) {
      return originAccessHub;
    }
  }

  // 2. Inter-transit verified transfer hubs
  if (pair === 'KRL_COMMUTER->TRANSJAKARTA' || pair === 'TRANSJAKARTA->KRL_COMMUTER') {
    return {
      hubName: 'Stasiun Grogol / Halte Grogol 1-2 (Latumeten)',
      place: {
        placeId: 'hub_stasiun_grogol_latumeten',
        displayName: 'Stasiun Grogol / Halte Grogol 1',
        formattedAddress: 'Jl. Prof. Dr. Latumeten, Grogol, Jakarta Barat',
        lat: -6.1618,
        lng: 106.7894,
        precision: 'PLACE_SPECIFIC',
        source: 'ADMIN_REGISTRY_PENDING_API',
        retrievedAt: now,
        expiresAt: exp,
      },
    };
  }
  if (pair === 'KRL_COMMUTER->MRT_JAKARTA' || pair === 'MRT_JAKARTA->KRL_COMMUTER') {
    return {
      hubName: 'Stasiun Sudirman / Stasiun MRT Dukuh Atas BNI',
      place: {
        placeId: 'hub_dukuh_atas_bni',
        displayName: 'Stasiun Sudirman / MRT Dukuh Atas BNI',
        formattedAddress: 'Dukuh Atas, Tanah Abang, Jakarta Pusat',
        lat: -6.2008,
        lng: 106.8228,
        precision: 'PLACE_SPECIFIC',
        source: 'ADMIN_REGISTRY_PENDING_API',
        retrievedAt: now,
        expiresAt: exp,
      },
    };
  }
  if (pair === 'MRT_JAKARTA->TRANSJAKARTA' || pair === 'TRANSJAKARTA->MRT_JAKARTA') {
    return {
      hubName: 'Stasiun MRT Dukuh Atas BNI / Halte Dukuh Atas 1',
      place: {
        placeId: 'hub_mrt_tj_dukuh_atas',
        displayName: 'Halte Dukuh Atas 1 / MRT Dukuh Atas',
        formattedAddress: 'Jl. Jend. Sudirman, Jakarta Pusat',
        lat: -6.2008,
        lng: 106.8228,
        precision: 'PLACE_SPECIFIC',
        source: 'ADMIN_REGISTRY_PENDING_API',
        retrievedAt: now,
        expiresAt: exp,
      },
    };
  }
  if (pair === 'LRT_JABODEBEK->TRANSJAKARTA' || pair === 'TRANSJAKARTA->LRT_JABODEBEK') {
    return {
      hubName: 'Stasiun LRT Dukuh Atas / Halte Dukuh Atas 2',
      place: {
        placeId: 'hub_lrt_tj_dukuh_atas',
        displayName: 'Stasiun LRT Dukuh Atas / Halte Dukuh Atas 2',
        formattedAddress: 'Setiabudi, Jakarta Selatan',
        lat: -6.2046,
        lng: 106.8256,
        precision: 'PLACE_SPECIFIC',
        source: 'ADMIN_REGISTRY_PENDING_API',
        retrievedAt: now,
        expiresAt: exp,
      },
    };
  }

  // 3. PUBLIC TRANSIT -> EGRESS_MODE (destination-side station/halte near Universitas Trisakti)
  if (fromSeg.isTransit && !toSeg.isTransit) {
    if (fromSeg.canonicalModeId === 'MRT_JAKARTA') {
      return {
        hubName: 'Stasiun MRT Dukuh Atas BNI (Akses Egress Menuju Trisakti)',
        place: {
          placeId: 'hub_egress_mrt_dukuh_atas',
          displayName: 'Stasiun MRT Dukuh Atas BNI',
          formattedAddress: 'Jl. Jend. Sudirman, Dukuh Atas, Jakarta Pusat',
          lat: -6.2008,
          lng: 106.8228,
          precision: 'PLACE_SPECIFIC',
          source: 'ADMIN_REGISTRY_PENDING_API',
          retrievedAt: now,
          expiresAt: exp,
        },
      };
    }
    if (fromSeg.canonicalModeId === 'LRT_JABODEBEK') {
      return {
        hubName: 'Stasiun LRT Dukuh Atas (Akses Egress Menuju Trisakti)',
        place: {
          placeId: 'hub_egress_lrt_dukuh_atas',
          displayName: 'Stasiun LRT Dukuh Atas',
          formattedAddress: 'Setiabudi, Jakarta Selatan',
          lat: -6.2046,
          lng: 106.8256,
          precision: 'PLACE_SPECIFIC',
          source: 'ADMIN_REGISTRY_PENDING_API',
          retrievedAt: now,
          expiresAt: exp,
        },
      };
    }
    if (fromSeg.canonicalModeId === 'KRL_COMMUTER') {
      return {
        hubName: 'Stasiun KRL Grogol (Akses Kampus Trisakti)',
        place: {
          placeId: 'hub_egress_stasiun_grogol',
          displayName: 'Stasiun KRL Grogol',
          formattedAddress: 'Jl. Prof. Dr. Latumeten, Grogol, Jakarta Barat',
          lat: -6.1618,
          lng: 106.7894,
          precision: 'PLACE_SPECIFIC',
          source: 'ADMIN_REGISTRY_PENDING_API',
          retrievedAt: now,
          expiresAt: exp,
        },
      };
    }
    return {
      hubName: 'Halte Grogol 1 / Stasiun Grogol (Akses Kampus Trisakti)',
      place: {
        placeId: 'hub_grogol_trisakti_feeder',
        displayName: 'Halte Grogol 1 / Stasiun Grogol',
        formattedAddress: 'Jl. Kyai Tapa / Latumeten, Grogol, Jakarta Barat',
        lat: -6.1652,
        lng: 106.7897,
        precision: 'PLACE_SPECIFIC',
        source: 'ADMIN_REGISTRY_PENDING_API',
        retrievedAt: now,
        expiresAt: exp,
      },
    };
  }

  // Fallback for non-transit -> non-transit (e.g. Motor -> Jalan Kaki near campus parking, >=250m from Trisakti)
  if (!fromSeg.isTransit && !toSeg.isTransit) {
    return {
      hubName: 'Area Parkir / Drop-Off Grogol (Simpang Kyai Tapa - Latumeten)',
      place: {
        placeId: 'hub_grogol_trisakti_dropoff',
        displayName: 'Area Drop-Off Grogol (Simpang Kyai Tapa)',
        formattedAddress: 'Jl. Kyai Tapa / Latumeten, Grogol, Jakarta Barat',
        lat: -6.1642,
        lng: 106.7903,
        precision: 'PLACE_SPECIFIC',
        source: 'ADMIN_REGISTRY_PENDING_API',
        retrievedAt: now,
        expiresAt: exp,
      },
    };
  }

  return null;
}

/**
 * Executes an ordered multimodal sequence segment-by-segment, preserving already
 * completed segments so pause/resume NEVER re-runs finished segments.
 * Verifies transit service evidence & inter-segment transfer hubs strictly.
 */
export async function executeMultimodalSequence(params: {
  gateway: RouteProviderGateway;
  origin: CanonicalPlace;
  destination: CanonicalPlace;
  modePlan: RespondentModePlan;
  geoResolution: GeographicResolution;
  departureProfile: DepartureTimeProfile;
  existingCompletedSegments?: RouteSegmentResult[];
  resultSource: 'GOOGLE_MAPS_LIVE' | 'API' | 'DRY_RUN_MOCK';
  routeGroupId?: string;
  onSegmentCompleted?: (segmentsSoFar: RouteSegmentResult[]) => Promise<void> | void;
}): Promise<{
  candidate: RouteCandidateInput;
  segments: RouteSegmentResult[];
  physicalRequests: number;
  billableElements: number;
}> {
  const {gateway, origin, destination, modePlan, geoResolution, departureProfile} = params;
  const existingMap = new Map<number, RouteSegmentResult>();
  for (const seg of params.existingCompletedSegments || []) {
    if (
      seg.status === 'COMPLETED' &&
      seg.distanceMeters !== null &&
      seg.distanceMeters > 0 &&
      seg.source !== 'DRY_RUN_MOCK'
    ) {
      existingMap.set(seg.segmentIndex, seg);
    }
  }

  const forceUnverifiedTransfer =
    gateway instanceof MockMapsGateway && Boolean(gateway.options.forceUnverifiedTransfer);
  const forceIncompleteIdx =
    gateway instanceof MockMapsGateway
      ? gateway.options.forceIncompleteMultimodalSegmentIndex
      : undefined;

  const builtSegments: RouteSegmentResult[] = [];
  let physicalRequests = 0;
  let billableElements = 0;

  let currentOrigin = origin;

  for (let i = 0; i < modePlan.segments.length; i++) {
    const segPlan = modePlan.segments[i];
    const nextSegPlan = i + 1 < modePlan.segments.length ? modePlan.segments[i + 1] : null;

    // Determine segment destination & verify transfer hub if moving to next segment
    let segDest: CanonicalPlace | null = destination;
    let transferStatus: RouteSegmentResult['transferVerificationStatus'] = 'NOT_APPLICABLE';
    let transferHubName: string | null = null;
    let transferNote: string | null = null;

    if (nextSegPlan) {
      const anchor = selectVerifiedTransferHubForPair(
        segPlan,
        nextSegPlan,
        currentOrigin,
        destination,
        forceUnverifiedTransfer
      );
      const transferCheck = verifyInterSegmentTransfer({
        fromModeId: segPlan.canonicalModeId,
        toModeId: nextSegPlan.canonicalModeId,
        transferHubName: anchor?.hubName,
        fromIsTransit: segPlan.isTransit,
        toIsTransit: nextSegPlan.isTransit,
      });

      transferStatus = transferCheck.status;
      transferHubName = transferCheck.hubName;
      transferNote = transferCheck.reason;

      if (anchor && transferStatus === 'VERIFIED_TRANSFER') {
        segDest = anchor.place;
      } else {
        // CRITICAL ANTI-LOOP GUARD (M-016 FIX):
        // NEVER fall back to `destination` (Kampus Trisakti) when an intermediate transfer hub
        // is unverified! Stop chaining honestly and emit TRANSFER_BELUM_TERVERIFIKASI with null distance.
        segDest = null;
      }
    }

    if (!segDest) {
      builtSegments.push({
        segmentIndex: segPlan.segmentIndex,
        rawModeText: segPlan.rawSegmentText,
        canonicalModeId: segPlan.canonicalModeId,
        segmentRole: segPlan.segmentRole,
        granularRole: segPlan.granularRole,
        serviceCategory: segPlan.serviceCategory,
        serviceId: segPlan.serviceId,
        serviceNameObserved: null,
        agencyNameObserved: null,
        lineNameObserved: null,
        originLabel: currentOrigin.displayName,
        originPlaceId: currentOrigin.placeId,
        originLat: currentOrigin.lat,
        originLng: currentOrigin.lng,
        destinationLabel: 'Simpul transfer belum terverifikasi',
        destinationPlaceId: null,
        destinationLat: null,
        destinationLng: null,
        distanceMeters: null,
        walkingAccessMeters: null,
        transitDistanceMeters: null,
        durationSeconds: null,
        source: params.resultSource,
        serviceVerificationStatus: segPlan.requiresServiceVerification ? 'SERVICE_UNVERIFIED' : 'NOT_APPLICABLE',
        transferVerificationStatus: 'TRANSFER_BELUM_TERVERIFIKASI',
        transferHubName: null,
        transferNote:
          transferNote ||
          `Simpul transfer antara ${segPlan.canonicalLabel} dan ${nextSegPlan?.canonicalLabel || 'segmen berikutnya'} belum terverifikasi. Rantai dihentikan agar tidak berputar ke tujuan akhir.`,
        status: 'INCOMPLETE',
        errorMessage:
          transferNote ||
          'Simpul transfer antar-segmen belum terverifikasi (TRANSFER_BELUM_TERVERIFIKASI); jarak tidak dihitung.',
      });

      // Mark remaining downstream segments honestly without fabricating endpoints or burning API calls
      for (let j = i + 1; j < modePlan.segments.length; j++) {
        const remPlan = modePlan.segments[j];
        builtSegments.push({
          segmentIndex: remPlan.segmentIndex,
          rawModeText: remPlan.rawSegmentText,
          canonicalModeId: remPlan.canonicalModeId,
          segmentRole: remPlan.segmentRole,
          granularRole: remPlan.granularRole,
          serviceCategory: remPlan.serviceCategory,
          serviceId: remPlan.serviceId,
          serviceNameObserved: null,
          agencyNameObserved: null,
          lineNameObserved: null,
          originLabel: 'Menunggu simpul transfer terverifikasi',
          originPlaceId: null,
          originLat: null,
          originLng: null,
          destinationLabel: j === modePlan.segments.length - 1 ? destination.displayName : 'Simpul transfer berikutnya',
          destinationPlaceId: j === modePlan.segments.length - 1 ? destination.placeId : null,
          destinationLat: j === modePlan.segments.length - 1 ? destination.lat : null,
          destinationLng: j === modePlan.segments.length - 1 ? destination.lng : null,
          distanceMeters: null,
          walkingAccessMeters: null,
          transitDistanceMeters: null,
          durationSeconds: null,
          source: params.resultSource,
          serviceVerificationStatus: remPlan.requiresServiceVerification ? 'SERVICE_UNVERIFIED' : 'NOT_APPLICABLE',
          transferVerificationStatus: 'TRANSFER_BELUM_TERVERIFIKASI',
          transferHubName: null,
          transferNote: 'Ditahan karena simpul transfer segmen sebelumnya belum terverifikasi.',
          status: 'INCOMPLETE',
          errorMessage: 'Segmen lanjutan tidak dihitung karena simpul transfer sebelumnya belum terverifikasi.',
        });
      }
      break;
    }

    // Reuse completed real segment on resume without re-calling provider
    const cachedSeg = existingMap.get(segPlan.segmentIndex);
    if (cachedSeg) {
      builtSegments.push({
        ...cachedSeg,
        segmentRole: cachedSeg.segmentRole ?? segPlan.segmentRole,
        granularRole: cachedSeg.granularRole ?? segPlan.granularRole,
        serviceCategory: cachedSeg.serviceCategory ?? segPlan.serviceCategory,
      });
      currentOrigin = segDest;
      continue;
    }

    // If explicitly simulating an incomplete segment (for tests)
    if (forceIncompleteIdx === segPlan.segmentIndex) {
      builtSegments.push({
        segmentIndex: segPlan.segmentIndex,
        rawModeText: segPlan.rawSegmentText,
        canonicalModeId: segPlan.canonicalModeId,
        segmentRole: segPlan.segmentRole,
        serviceCategory: segPlan.serviceCategory,
        serviceId: segPlan.serviceId,
        serviceNameObserved: null,
        agencyNameObserved: null,
        lineNameObserved: null,
        originLabel: currentOrigin.displayName,
        originPlaceId: currentOrigin.placeId,
        originLat: currentOrigin.lat,
        originLng: currentOrigin.lng,
        destinationLabel: segDest.displayName,
        destinationPlaceId: segDest.placeId,
        destinationLat: segDest.lat,
        destinationLng: segDest.lng,
        distanceMeters: null,
        walkingAccessMeters: null,
        transitDistanceMeters: null,
        durationSeconds: null,
        source: params.resultSource,
        serviceVerificationStatus: segPlan.requiresServiceVerification ? 'SERVICE_UNVERIFIED' : 'NOT_APPLICABLE',
        transferVerificationStatus: transferStatus,
        transferHubName,
        transferNote,
        status: 'INCOMPLETE',
        errorMessage: `Segmen ${segPlan.segmentIndex} (${segPlan.canonicalLabel}) tidak memperoleh jarak jaringan valid dari provider.`,
      });
      currentOrigin = segDest;
      continue;
    }

    if (!segPlan.providerTravelMode) {
      builtSegments.push({
        segmentIndex: segPlan.segmentIndex,
        rawModeText: segPlan.rawSegmentText,
        canonicalModeId: segPlan.canonicalModeId,
        segmentRole: segPlan.segmentRole,
        serviceCategory: segPlan.serviceCategory,
        serviceId: segPlan.serviceId,
        serviceNameObserved: null,
        agencyNameObserved: null,
        lineNameObserved: null,
        originLabel: currentOrigin.displayName,
        originPlaceId: currentOrigin.placeId,
        originLat: currentOrigin.lat,
        originLng: currentOrigin.lng,
        destinationLabel: segDest.displayName,
        destinationPlaceId: segDest.placeId,
        destinationLat: segDest.lat,
        destinationLng: segDest.lng,
        distanceMeters: null,
        walkingAccessMeters: null,
        transitDistanceMeters: null,
        durationSeconds: null,
        source: params.resultSource,
        serviceVerificationStatus: 'SERVICE_UNVERIFIED',
        transferVerificationStatus: transferStatus,
        transferHubName,
        transferNote,
        status: 'FAILED',
        errorMessage: 'Moda segmen belum terpetakan ke mode provider.',
      });
      currentOrigin = segDest;
      continue;
    }

    const res = await gateway.computeRoutes({
      origin: currentOrigin,
      destination: segDest,
      travelMode: segPlan.providerTravelMode,
      expectedCanonicalModeId: segPlan.canonicalModeId,
      departureProfile,
      routeGroupId: params.routeGroupId,
      segmentId: `SEG-${segPlan.segmentIndex}`,
      regionHint: {
        kecamatan: geoResolution.kecamatan,
        kotaKabupaten: geoResolution.kotaKabupaten,
      },
    });
    physicalRequests += res.physicalRequests;
    billableElements += res.billableElements;

    // Pick shortest compliant candidate for this segment
    let chosen: RouteCandidateInput | null = null;
    let svcStatus: RouteSegmentResult['serviceVerificationStatus'] = segPlan.requiresServiceVerification
      ? 'SERVICE_UNVERIFIED'
      : 'NOT_APPLICABLE';
    let observedAgency: string | null = null;
    let observedLine: string | null = null;

    const sortedByDist = [...res.candidates]
      .filter((c) => c.totalDistanceMeters !== null && c.totalDistanceMeters > 0)
      .sort((a, b) => (a.totalDistanceMeters ?? Infinity) - (b.totalDistanceMeters ?? Infinity));

    for (const c of sortedByDist) {
      if (segPlan.requiresServiceVerification) {
        const check = verifyTransitServiceEvidence({
          expectedModeId: segPlan.canonicalModeId,
          observedSteps: c.observedSteps,
        });
        if (check.verified) {
          chosen = c;
          svcStatus = 'VERIFIED';
          const ts = c.observedSteps.find((s) => s.travelMode === 'TRANSIT');
          observedAgency = ts?.agencyName || null;
          observedLine = ts?.lineName || ts?.lineShortName || null;
          break;
        }
      } else {
        chosen = c;
        break;
      }
    }

    if (!chosen && sortedByDist.length > 0 && segPlan.requiresServiceVerification) {
      chosen = sortedByDist[0];
      svcStatus = 'SERVICE_UNVERIFIED';
    }

    if (!chosen || chosen.totalDistanceMeters === null) {
      builtSegments.push({
        segmentIndex: segPlan.segmentIndex,
        rawModeText: segPlan.rawSegmentText,
        canonicalModeId: segPlan.canonicalModeId,
        segmentRole: segPlan.segmentRole,
        serviceCategory: segPlan.serviceCategory,
        serviceId: segPlan.serviceId,
        serviceNameObserved: null,
        agencyNameObserved: null,
        lineNameObserved: null,
        originLabel: currentOrigin.displayName,
        originPlaceId: currentOrigin.placeId,
        originLat: currentOrigin.lat,
        originLng: currentOrigin.lng,
        destinationLabel: segDest.displayName,
        destinationPlaceId: segDest.placeId,
        destinationLat: segDest.lat,
        destinationLng: segDest.lng,
        distanceMeters: null,
        walkingAccessMeters: null,
        transitDistanceMeters: null,
        durationSeconds: null,
        source: params.resultSource,
        serviceVerificationStatus: svcStatus,
        transferVerificationStatus: transferStatus,
        transferHubName,
        transferNote,
        status: 'INCOMPLETE',
        errorMessage: `Provider tidak mengembalikan jarak jaringan untuk segmen ${segPlan.segmentIndex}.`,
      });
    } else {
      // Strictly use true point-to-point segment distance (NO synthetic percentage splitting, NO merging feeder into transit!)
      const segTotal = Math.round(chosen.totalDistanceMeters);
      const segTransit = segPlan.isTransit ? (chosen.transitDistanceMeters ?? segTotal) : 0;
      const segWalk = chosen.walkingDistanceMeters ?? 0;
      const segDur = chosen.durationSeconds;

      builtSegments.push({
        segmentIndex: segPlan.segmentIndex,
        rawModeText: segPlan.rawSegmentText,
        canonicalModeId: segPlan.canonicalModeId,
        segmentRole: segPlan.segmentRole,
        granularRole: segPlan.granularRole,
        serviceCategory: segPlan.serviceCategory,
        serviceId: segPlan.serviceId,
        serviceNameObserved: observedLine || segPlan.canonicalLabel,
        agencyNameObserved: observedAgency,
        lineNameObserved: observedLine,
        originLabel: currentOrigin.displayName,
        originPlaceId: currentOrigin.placeId,
        originLat: currentOrigin.lat,
        originLng: currentOrigin.lng,
        destinationLabel: segDest.displayName,
        destinationPlaceId: segDest.placeId,
        destinationLat: segDest.lat,
        destinationLng: segDest.lng,
        distanceMeters: segTotal,
        walkingAccessMeters: segWalk,
        transitDistanceMeters: segTransit,
        durationSeconds: segDur,
        source: params.resultSource,
        serviceVerificationStatus: svcStatus,
        transferVerificationStatus: transferStatus,
        transferHubName,
        transferNote,
        status: 'COMPLETED',
        errorMessage: null,
      });

      if (params.onSegmentCompleted && params.resultSource !== 'DRY_RUN_MOCK') {
        await params.onSegmentCompleted([...builtSegments]);
      }
    }

    currentOrigin = segDest;
  }

  const allComplete =
    builtSegments.length === modePlan.segments.length &&
    builtSegments.every(
      (s) =>
        s.status === 'COMPLETED' &&
        s.distanceMeters !== null &&
        s.distanceMeters > 0 &&
        s.transferVerificationStatus !== 'TRANSFER_BELUM_TERVERIFIKASI'
    );
  const totalDistanceMeters = allComplete
    ? builtSegments.reduce((acc, s) => acc + (s.distanceMeters || 0), 0)
    : null;
  const transitDistanceMeters = allComplete
    ? builtSegments.reduce((acc, s) => acc + (s.transitDistanceMeters || 0), 0)
    : null;
  const walkingDistanceMeters = allComplete
    ? builtSegments.reduce((acc, s) => acc + (s.walkingAccessMeters || 0), 0)
    : null;
  const durationSeconds = allComplete
    ? builtSegments.reduce((acc, s) => acc + (s.durationSeconds || 0), 0)
    : null;

  const mainSegmentPlan =
    modePlan.segments.find((s) => s.segmentRole === 'MAIN_MODE') ?? modePlan.segments[0];

  const candidate: RouteCandidateInput = {
    candidateId: `cand_multimodal_${modePlan.segments.length}seg`,
    providerTravelMode: mainSegmentPlan?.providerTravelMode || 'TRANSIT',
    totalDistanceMeters,
    transitDistanceMeters,
    walkingDistanceMeters,
    durationSeconds,
    transferCount: Math.max(0, modePlan.segments.length - 1),
    observedSteps: [],
    segments: builtSegments,
  };

  return {
    candidate,
    segments: builtSegments,
    physicalRequests,
    billableElements,
  };
}
