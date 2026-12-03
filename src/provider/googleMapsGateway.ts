import {
  ALGORITHM_VERSION,
  DEFAULT_CACHE_TTL_DAYS,
  TRANSIT_REGISTRY_VERSION,
  type ApiServiceProbeResult,
  type ApiServiceProbeState,
  type ApiSlotId,
  type ApiSlotPublicView,
  type ApiSlotsSummaryResponse,
  type ApiSlotStatus,
  type CanonicalModeId,
  type CanonicalPlace,
  type DepartureTimeProfile,
  type EvaluatedHubCandidateRecord,
  type GeographicResolution,
  type HubVerificationTier,
  type LastMileCandidateOption,
  type LastMileReconstructionDetails,
  type ModeSegmentPlan,
  type OriginPrecisionClass,
  type PhysicalApiLogRecord,
  type ProviderErrorCategory,
  type ProviderTravelMode,
  type RespondentModePlan,
  type RouteCandidateInput,
  type RouteSegmentResult,
  type SecretManagerHealthView,
  type SegmentCacheEntry,
  type ServiceVerificationTier,
  type VerificationMethod,
} from '../domain/types';
import {
  findDestinationKrlStationCandidates,
  findKrlNetworkPaths,
  KRL_NETWORK_GRAPH_VERSION,
  resolveKrlStation,
  type DestinationStationCandidate,
} from '../intelligence/transitNetworkGraph';
import {
  getAvailableTransitServicesForRegion,
  getTransitServiceByCanonicalMode,
  JABODETABEK_CURATED_ACCESS_HUBS,
  verifyInterSegmentTransfer,
  verifyTransitServiceEvidence,
} from '../intelligence/transitRegistry';
import {computeGeodesicMeters, metersToKm2Decimals} from '../routing/distanceValidation';
import {buildSegmentFingerprint, buildSegmentPlaceKey} from '../routing/routeGrouping';
import {buildDepartureProfileKey} from '../routing/routePolicy';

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
      return 'QUOTA_EXCEEDED: Kuota Google Maps Platform pada project slot ini habis. Jika tersedia slot standby pada project berbeda yang terverifikasi, sistem akan melakukan failover otomatis; jika tidak tersedia, batch dijeda aman.';
    case 'RATE_LIMITED':
    case 'RATE_LIMIT':
      return 'RATE_LIMITED: Batas laju QPS tercapai. Sistem menerapkan backoff pada slot aktif dan dapat berpindah otomatis ke slot standby project berbeda jika tersedia.';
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
  expandKrlNetworkGraph?: boolean;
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
                vehicle?: {type?: string; name?: {text?: string}};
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
    keywords: ['jelambar', 'wijaya kusuma'],
    displayName: 'Jelambar, Grogol Petamburan, Jakarta Barat',
    formattedAddress: 'Jelambar, Kecamatan Grogol Petamburan, Kota Jakarta Barat, DKI Jakarta',
    lat: -6.1612,
    lng: 106.7834,
    baseRoadMetersToTrisakti: 4298,
  },
  {
    keywords: ['grogol', 'tomang', 'tanjung duren'],
    displayName: 'Grogol Petamburan, Jakarta Barat',
    formattedAddress: 'Grogol Petamburan, Kota Jakarta Barat, DKI Jakarta',
    lat: -6.165,
    lng: 106.785,
    baseRoadMetersToTrisakti: 5631,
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
    keywords: ['fatmawati', 'rs fatmawati', 'lebak bulus', 'pondok labu', 'cipete'],
    displayName: 'Fatmawati / Lebak Bulus, Jakarta Selatan',
    formattedAddress: 'Fatmawati, Cilandak, Kota Jakarta Selatan, DKI Jakarta',
    lat: -6.2925,
    lng: 106.7926,
    baseRoadMetersToTrisakti: 19200,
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
    keywords: [
      'kabupaten tangerang',
      'kantor bupati tangerang',
      'tigaraksa',
      'cikupa',
      'balaraja',
      'curug',
      'legok',
      'pasar kemis',
      'kelapa dua',
      'sepatan',
      'panongan',
      'pagedangan',
      'kosambi',
      'rajeg',
    ],
    displayName: 'Kantor Bupati Tangerang (Tigaraksa), Kabupaten Tangerang',
    formattedAddress: 'Tigaraksa, Kabupaten Tangerang, Banten',
    lat: -6.2700317,
    lng: 106.484414,
    baseRoadMetersToTrisakti: 43893,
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
    const geo = computeGeodesicMeters(origin.lat, origin.lng, destination.lat, destination.lng);
    const isHubPoint =
      origin.placeId?.startsWith('hub_') ||
      /^(?:stasiun|halte|simpul|area)\s+/i.test(origin.displayName || '');
    const destIsTrisakti =
      destination.placeId === DEFAULT_TRISAKTI_DESTINATION.placeId ||
      destination.displayName.toLowerCase().includes('trisakti');
    if (destIsTrisakti && !isHubPoint && geo >= 2500) {
      const labelLower = `${origin.displayName} ${origin.formattedAddress}`.toLowerCase();
      let matched: (typeof KNOWN_JABODETABEK_ANCHORS)[number] | undefined;
      let bestKwLen = -1;
      for (const anchor of KNOWN_JABODETABEK_ANCHORS) {
        for (const kw of anchor.keywords) {
          if (labelLower.includes(kw) && kw.length > bestKwLen) {
            bestKwLen = kw.length;
            matched = anchor;
          }
        }
      }
      if (matched) {
        return Math.max(matched.baseRoadMetersToTrisakti, Math.round(geo * 1.18));
      }
    }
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

    // Multi-line KRL graph synthesis (e.g., Tigaraksa -> Tanah Abang -> Duri -> Grogol)
    if (req.expectedCanonicalModeId === 'KRL_COMMUTER') {
      const originSt = resolveKrlStation(req.origin.displayName);
      const destSt =
        resolveKrlStation(req.destination.displayName) ||
        (req.destination.displayName.toLowerCase().includes('trisakti')
          ? resolveKrlStation('krl_grogol')
          : null);
      if (
        originSt &&
        destSt &&
        originSt.stationId !== destSt.stationId &&
        (req.expandKrlNetworkGraph || originSt.lines.includes('krl_rangkasbitung'))
      ) {
        const krlPaths = findKrlNetworkPaths({
          originStationId: originSt.stationId,
          destinationStationId: destSt.stationId,
          maxPaths: 2,
        });
        const primaryPath = krlPaths[0];
        if (primaryPath && primaryPath.legs.length >= 2) {
          const svcKrl = getTransitServiceByCanonicalMode('KRL_COMMUTER');
          const krlAgency = svcKrl?.operator || 'PT Kereta Commuter Indonesia (KAI Commuter)';
          const buildCandidateFromPath = (
            path: typeof primaryPath,
            idx: number
          ): RouteCandidateInput => {
            const scale = idx === 0 ? 1.06 : 1.16;
            const steps: RouteCandidateInput['observedSteps'] = [];
            let sumTransit = 0;
            let sumWalk = 0;
            for (const leg of path.legs) {
              const legMeters = Math.max(1200, Math.round(leg.estimatedTrackMeters * scale));
              sumTransit += legMeters;
              steps.push({
                travelMode: 'TRANSIT',
                vehicleType: 'COMMUTER_TRAIN',
                agencyName: krlAgency,
                lineName: leg.lineName,
                departureStop: leg.fromStationName,
                arrivalStop: leg.toStationName,
                distanceMeters: legMeters,
              });
              if (leg.transferNote) {
                const walkTransfer = 90;
                sumWalk += walkTransfer;
                steps.push({
                  travelMode: 'WALK',
                  distanceMeters: walkTransfer,
                });
              }
            }
            const totalMeters = sumTransit + sumWalk;
            return {
              candidateId: `cand_krl_graph_${idx + 1}`,
              providerTravelMode: 'TRANSIT',
              totalDistanceMeters: totalMeters,
              transitDistanceMeters: sumTransit,
              walkingDistanceMeters: sumWalk,
              durationSeconds: Math.round(totalMeters / (idx === 0 ? 7.2 : 6.6)) + path.transferCount * 240,
              transferCount: path.transferCount,
              observedSteps: steps,
            };
          };
          return krlPaths.map((p, idx) => buildCandidateFromPath(p, idx));
        }
      }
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
  hubId: string;
  hubName: string;
  coordinateSource: string;
  geodesicFromOriginMeters: number;
  place: CanonicalPlace;
}

function selectOriginAccessHubCandidates(params: {
  origin: CanonicalPlace;
  destination: CanonicalPlace;
  targetTransitModeId: CanonicalModeId;
  nowIso: string;
  expIso: string;
  maxCandidates?: number;
  excludeHubNear?: CanonicalPlace | null;
}): CanonicalTransferAnchor[] {
  const {origin, destination, targetTransitModeId, nowIso, expIso, maxCandidates = 3, excludeHubNear} = params;
  const candidates = JABODETABEK_CURATED_ACCESS_HUBS.filter((h) =>
    h.modes.includes(targetTransitModeId)
  );
  if (candidates.length === 0) return [];

  const originToDest = computeGeodesicMeters(
    origin.lat,
    origin.lng,
    destination.lat,
    destination.lng
  );
  const ranked: Array<{spec: (typeof JABODETABEK_CURATED_ACCESS_HUBS)[number]; distFromOrigin: number}> = [];

  for (const spec of candidates) {
    const distFromOrigin = computeGeodesicMeters(origin.lat, origin.lng, spec.lat, spec.lng);
    const distToDest = computeGeodesicMeters(spec.lat, spec.lng, destination.lat, destination.lng);
    // Avoid zero-distance self-loop (<= 200m from origin), jumping directly onto destination (<= 250m),
    // or boarding at the same station/hub where egress will immediately alight (zero-loop trunk)!
    if (distFromOrigin <= 200 || distToDest <= 250) {
      continue;
    }
    if (excludeHubNear) {
      const distToExclude = computeGeodesicMeters(spec.lat, spec.lng, excludeHubNear.lat, excludeHubNear.lng);
      if (distToExclude <= 250) {
        continue;
      }
    }
    const maxFeederRadiusMeters = originToDest > 25_000 ? 35_000 : 20_000;
    if (distFromOrigin > maxFeederRadiusMeters) {
      continue;
    }
    if (originToDest > 3_000 && distFromOrigin > originToDest * 0.85) {
      continue;
    }
    ranked.push({spec, distFromOrigin});
  }

  ranked.sort((a, b) => a.distFromOrigin - b.distFromOrigin);

  return ranked.slice(0, maxCandidates).map((item) => ({
    hubId: item.spec.id,
    hubName: item.spec.name,
    coordinateSource: item.spec.coordinateSource,
    geodesicFromOriginMeters: item.distFromOrigin,
    place: {
      placeId: `hub_access_${item.spec.id}`,
      displayName: item.spec.name,
      formattedAddress: item.spec.address,
      lat: item.spec.lat,
      lng: item.spec.lng,
      precision: 'PLACE_SPECIFIC',
      source: 'ADMIN_REGISTRY_PENDING_API',
      retrievedAt: nowIso,
      expiresAt: expIso,
    },
  }));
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

  // 1. ACCESS_FEEDER -> PUBLIC TRANSIT: pick origin-side station/halte near the respondent's origin
  if (fromSeg.segmentRole === 'ACCESS_FEEDER' && toSeg.isTransit) {
    const candidates = selectOriginAccessHubCandidates({
      origin: currentOrigin,
      destination,
      targetTransitModeId: toSeg.canonicalModeId,
      nowIso: now,
      expIso: exp,
      maxCandidates: 1,
    });
    if (candidates[0]) {
      return candidates[0];
    }
  }

  const geoDist = (lat: number, lng: number) =>
    computeGeodesicMeters(currentOrigin.lat, currentOrigin.lng, lat, lng);

  // 2. Inter-transit verified transfer hubs
  if (pair === 'KRL_COMMUTER->TRANSJAKARTA' || pair === 'TRANSJAKARTA->KRL_COMMUTER') {
    return {
      hubId: 'hub_stasiun_grogol_latumeten',
      hubName: 'Stasiun Grogol / Halte Grogol 1-2 (Latumeten)',
      coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED',
      geodesicFromOriginMeters: geoDist(-6.1618, 106.7894),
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
      hubId: 'hub_dukuh_atas_bni',
      hubName: 'Stasiun Sudirman / Stasiun MRT Dukuh Atas BNI',
      coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED',
      geodesicFromOriginMeters: geoDist(-6.2008, 106.8228),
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
      hubId: 'hub_mrt_tj_dukuh_atas',
      hubName: 'Stasiun MRT Dukuh Atas BNI / Halte Dukuh Atas 1',
      coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED',
      geodesicFromOriginMeters: geoDist(-6.2008, 106.8228),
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
      hubId: 'hub_lrt_tj_dukuh_atas',
      hubName: 'Stasiun LRT Dukuh Atas / Halte Dukuh Atas 2',
      coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED',
      geodesicFromOriginMeters: geoDist(-6.2046, 106.8256),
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
        hubId: 'hub_egress_mrt_dukuh_atas',
        hubName: 'Stasiun MRT Dukuh Atas BNI (Akses Egress Menuju Trisakti)',
        coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED',
        geodesicFromOriginMeters: geoDist(-6.2008, 106.8228),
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
        hubId: 'hub_egress_lrt_dukuh_atas',
        hubName: 'Stasiun LRT Dukuh Atas (Akses Egress Menuju Trisakti)',
        coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED',
        geodesicFromOriginMeters: geoDist(-6.2046, 106.8256),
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
        hubId: 'hub_egress_stasiun_grogol',
        hubName: 'Stasiun KRL Grogol (Akses Kampus Trisakti)',
        coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED',
        geodesicFromOriginMeters: geoDist(-6.1618, 106.7894),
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
      hubId: 'hub_grogol_trisakti_feeder',
      hubName: 'Halte Grogol 1 / Stasiun Grogol (Akses Kampus Trisakti)',
      coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED',
      geodesicFromOriginMeters: geoDist(-6.1652, 106.7897),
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
      hubId: 'hub_grogol_trisakti_dropoff',
      hubName: 'Area Parkir / Drop-Off Grogol (Simpang Kyai Tapa - Latumeten)',
      coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED',
      geodesicFromOriginMeters: geoDist(-6.167, 106.7902),
      place: {
        placeId: 'hub_grogol_trisakti_dropoff',
        displayName: 'Area Drop-Off Grogol (Simpang Kyai Tapa)',
        formattedAddress: 'Jl. Kyai Tapa / Latumeten, Grogol, Jakarta Barat',
        lat: -6.1670,
        lng: 106.7902,
        precision: 'PLACE_SPECIFIC',
        source: 'ADMIN_REGISTRY_PENDING_API',
        retrievedAt: now,
        expiresAt: exp,
      },
    };
  }

  return null;
}

function isSegmentCacheEntryFresh(entry: SegmentCacheEntry | undefined): entry is SegmentCacheEntry {
  if (!entry) return false;
  if ((entry.source as string) === 'DRY_RUN_MOCK') return false;
  if (entry.algorithmVersion !== ALGORITHM_VERSION) return false;
  if (entry.transitRegistryVersion !== TRANSIT_REGISTRY_VERSION) return false;
  const expMs = Date.parse(entry.expiresAt);
  if (!Number.isFinite(expMs) || expMs <= Date.now()) return false;
  if (entry.segment.status !== 'COMPLETED') return false;
  if (entry.segment.distanceMeters === null || entry.segment.distanceMeters <= 0) return false;
  if ((entry.segment.source as string) === 'DRY_RUN_MOCK') return false;
  return true;
}

async function computeOrLoadSingleSegment(params: {
  gateway: RouteProviderGateway;
  segPlan: ModeSegmentPlan;
  segOrigin: CanonicalPlace;
  segDest: CanonicalPlace;
  geoResolution: GeographicResolution;
  departureProfile: DepartureTimeProfile;
  departureProfileKey: string;
  resultSource: 'GOOGLE_MAPS_LIVE' | 'API' | 'DRY_RUN_MOCK';
  routeGroupId?: string;
  segmentCache?: Record<string, SegmentCacheEntry>;
  transferStatus: RouteSegmentResult['transferVerificationStatus'];
  transferHubName: string | null;
  transferNote: string | null;
  hubVerificationTier: HubVerificationTier;
  hubCoordinateSource: string | null;
  forceIncompleteIdx?: number;
  expandKrlNetworkGraph?: boolean;
}): Promise<{
  segment: RouteSegmentResult;
  observedSteps?: RouteCandidateInput['observedSteps'];
  cacheEntry?: SegmentCacheEntry;
  physicalRequests: number;
  billableElements: number;
}> {
  const {
    gateway,
    segPlan,
    segOrigin,
    segDest,
    geoResolution,
    departureProfile,
    departureProfileKey,
    resultSource,
    segmentCache,
    transferStatus,
    transferHubName,
    transferNote,
    hubVerificationTier,
    hubCoordinateSource,
    forceIncompleteIdx,
  } = params;

  const segFp = buildSegmentFingerprint({
    origin: segOrigin,
    destination: segDest,
    canonicalModeId: segPlan.canonicalModeId,
    serviceId: segPlan.serviceId,
    departureProfileKey,
  });

  // Check persistent Segment-Level Cache (NEVER hits DRY_RUN_MOCK, re-verifies observedSteps if present)
  if (resultSource !== 'DRY_RUN_MOCK' && segmentCache && isSegmentCacheEntryFresh(segmentCache[segFp])) {
    const hit = segmentCache[segFp];
    let verifiedFromCache = hit.segment.serviceVerificationStatus !== 'SERVICE_UNVERIFIED';
    let cachedTier: ServiceVerificationTier =
      hit.segment.serviceVerificationTier ||
      (hit.segment.serviceVerificationStatus === 'VERIFIED' ? 'VERIFIED_OPERATOR' : 'NOT_APPLICABLE');
    let cachedReason = hit.segment.serviceVerificationReason ?? null;
    let cachedEvidence = hit.segment.serviceVerificationEvidence ?? [];

    if (segPlan.requiresServiceVerification && hit.candidateObservedSteps?.length) {
      const recheck = verifyTransitServiceEvidence({
        expectedModeId: segPlan.canonicalModeId,
        observedSteps: hit.candidateObservedSteps,
      });
      verifiedFromCache = recheck.verified;
      cachedTier = recheck.tier;
      cachedReason = recheck.reason;
      cachedEvidence = recheck.evidenceMatched;
    }

    if (verifiedFromCache) {
      return {
        segment: {
          ...hit.segment,
          segmentIndex: segPlan.segmentIndex,
          rawModeText: segPlan.rawSegmentText,
          segmentRole: segPlan.segmentRole,
          granularRole: segPlan.granularRole,
          serviceCategory: segPlan.serviceCategory,
          transferVerificationStatus: transferStatus,
          transferHubName,
          transferNote,
          hubVerificationTier,
          hubCoordinateSource,
          serviceVerificationTier: cachedTier,
          serviceVerificationReason: cachedReason,
          serviceVerificationEvidence: cachedEvidence,
          source: 'CACHE_GOOGLE_MAPS',
          cacheHitSource: 'SEGMENT_CACHE',
        },
        observedSteps: hit.candidateObservedSteps,
        physicalRequests: 0,
        billableElements: 0,
      };
    }
  }

  if (forceIncompleteIdx === segPlan.segmentIndex) {
    return {
      segment: {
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
        vehicleTypeObserved: null,
        departureStopObserved: null,
        arrivalStopObserved: null,
        originLabel: segOrigin.displayName,
        originPlaceId: segOrigin.placeId,
        originLat: segOrigin.lat,
        originLng: segOrigin.lng,
        destinationLabel: segDest.displayName,
        destinationPlaceId: segDest.placeId,
        destinationLat: segDest.lat,
        destinationLng: segDest.lng,
        distanceMeters: null,
        walkingAccessMeters: null,
        transitDistanceMeters: null,
        durationSeconds: null,
        source: resultSource,
        serviceVerificationStatus: segPlan.requiresServiceVerification ? 'SERVICE_UNVERIFIED' : 'NOT_APPLICABLE',
        serviceVerificationTier: segPlan.requiresServiceVerification ? 'SERVICE_UNVERIFIED' : 'NOT_APPLICABLE',
        serviceVerificationReason: null,
        serviceVerificationEvidence: [],
        serviceMissingEvidence: [],
        verificationMethod: segPlan.requiresServiceVerification ? 'SERVICE_UNVERIFIED' : 'NOT_APPLICABLE',
        evidenceSource: null,
        modeEvidence: 'REPORTED',
        isInferredAccess: false,
        transferVerificationStatus: transferStatus,
        hubVerificationTier,
        hubCoordinateSource,
        transferHubName,
        transferNote,
        cacheHitSource: null,
        status: 'INCOMPLETE',
        errorMessage: `Segmen ${segPlan.segmentIndex} (${segPlan.canonicalLabel}) tidak memperoleh jarak jaringan valid dari provider.`,
      },
      physicalRequests: 0,
      billableElements: 0,
    };
  }

  if (!segPlan.providerTravelMode) {
    return {
      segment: {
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
        vehicleTypeObserved: null,
        departureStopObserved: null,
        arrivalStopObserved: null,
        originLabel: segOrigin.displayName,
        originPlaceId: segOrigin.placeId,
        originLat: segOrigin.lat,
        originLng: segOrigin.lng,
        destinationLabel: segDest.displayName,
        destinationPlaceId: segDest.placeId,
        destinationLat: segDest.lat,
        destinationLng: segDest.lng,
        distanceMeters: null,
        walkingAccessMeters: null,
        transitDistanceMeters: null,
        durationSeconds: null,
        source: resultSource,
        serviceVerificationStatus: 'SERVICE_UNVERIFIED',
        serviceVerificationTier: 'SERVICE_UNVERIFIED',
        serviceVerificationReason: 'Moda segmen belum terpetakan ke mode provider.',
        serviceVerificationEvidence: [],
        serviceMissingEvidence: ['Provider travelMode belum terpetakan.'],
        verificationMethod: 'SERVICE_UNVERIFIED',
        modeEvidence: 'REPORTED',
        isInferredAccess: false,
        transferVerificationStatus: transferStatus,
        hubVerificationTier,
        hubCoordinateSource,
        transferHubName,
        transferNote,
        cacheHitSource: null,
        status: 'FAILED',
        errorMessage: 'Moda segmen belum terpetakan ke mode provider.',
      },
      physicalRequests: 0,
      billableElements: 0,
    };
  }

  const res = await gateway.computeRoutes({
    origin: segOrigin,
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
    expandKrlNetworkGraph: params.expandKrlNetworkGraph,
  });

  let chosen: RouteCandidateInput | null = null;
  let svcStatus: RouteSegmentResult['serviceVerificationStatus'] = segPlan.requiresServiceVerification
    ? 'SERVICE_UNVERIFIED'
    : 'NOT_APPLICABLE';
  let svcTier: ServiceVerificationTier = segPlan.requiresServiceVerification
    ? 'SERVICE_UNVERIFIED'
    : 'NOT_APPLICABLE';
  let svcReason: string | null = null;
  let svcEvidence: string[] = [];
  let svcMissing: string[] = [];
  let verificationMethod: VerificationMethod = segPlan.requiresServiceVerification ? 'SERVICE_UNVERIFIED' : 'NOT_APPLICABLE';
  let evidenceSource: string | null = null;
  let lineId: string | null = null;
  let stationIds: string[] | undefined = undefined;
  let providerEvidence: RouteSegmentResult['providerEvidence'] = null;
  let registryEvidence: RouteSegmentResult['registryEvidence'] = null;
  let verificationTimestamp: string | null = null;
  let observedAgency: string | null = null;
  let observedLine: string | null = null;
  let vehicleTypeObserved: string | null = null;
  let departureStopObserved: string | null = null;
  let arrivalStopObserved: string | null = null;
  const unverifiedCandidates: NonNullable<RouteSegmentResult['unverifiedCandidateEvidence']> = [];

  const sortedByDist = [...res.candidates]
    .filter((c) => c.totalDistanceMeters !== null && c.totalDistanceMeters > 0)
    .sort((a, b) => (a.totalDistanceMeters ?? Infinity) - (b.totalDistanceMeters ?? Infinity));

  for (const c of sortedByDist) {
    const firstTransit = c.observedSteps.find((s) => s.travelMode === 'TRANSIT');
    if (segPlan.requiresServiceVerification) {
      const check = verifyTransitServiceEvidence({
        expectedModeId: segPlan.canonicalModeId,
        observedSteps: c.observedSteps,
      });
      const isProxyTjBusCorridor =
        !check.verified &&
        geoResolution.isProxy &&
        segPlan.canonicalModeId === 'TRANSJAKARTA' &&
        c.observedSteps.some(
          (s) =>
            s.travelMode === 'TRANSIT' &&
            (s.distanceMeters ?? 0) > 0 &&
            (s.vehicleType === 'BUS' ||
              s.vehicleType === 'BUS_TRANSIT' ||
              /bus|koridor|transjabodetabek|grogol|balaraja|rambutan|kalideres/i.test(
                `${s.agencyName || ''} ${s.lineName || ''} ${s.arrivalStop || ''}`
              ))
        );

      if (check.verified || isProxyTjBusCorridor) {
        chosen = c;
        svcStatus = 'VERIFIED';
        svcTier = check.verified ? check.tier : 'INFERRED_SERVICE';
        svcReason = check.verified
          ? check.reason
          : 'Koridor bus/BRT terdeteksi pada rute proksi untuk layanan TransJakarta/TransJabodetabek.';
        svcEvidence = check.verified ? check.evidenceMatched : ['proxy_bus_corridor'];
        svcMissing = check.missingEvidence;
        verificationMethod =
          check.verificationMethod ||
          (check.tier === 'VERIFIED_OPERATOR'
            ? 'PROVIDER_OPERATOR'
            : check.tier === 'VERIFIED_LINE'
              ? 'PROVIDER_LINE'
              : check.tier === 'NETWORK_TOPOLOGY_VERIFIED'
                ? 'NETWORK_TOPOLOGY_EVIDENCE'
                : 'STATION_CORRIDOR');
        evidenceSource =
          check.evidenceSource || `PROVIDER+TRANSIT_REGISTRY(${TRANSIT_REGISTRY_VERSION})`;
        lineId = check.lineId ?? null;
        stationIds = check.stationIds;
        providerEvidence = check.providerEvidence ?? null;
        registryEvidence = check.registryEvidence ?? null;
        verificationTimestamp = check.verificationTimestamp ?? new Date().toISOString();
        observedAgency = check.verified
          ? check.observedAgency || firstTransit?.agencyName || null
          : firstTransit?.agencyName || 'Koridor Bus / TransJabodetabek (Proksi)';
        observedLine = check.observedLine || firstTransit?.lineName || firstTransit?.lineShortName || null;
        vehicleTypeObserved = check.observedVehicleTypes[0] || firstTransit?.vehicleType || null;
        departureStopObserved = firstTransit?.departureStop || check.observedStops[0] || null;
        arrivalStopObserved =
          [...c.observedSteps].reverse().find((s) => s.travelMode === 'TRANSIT')?.arrivalStop ||
          firstTransit?.arrivalStop ||
          null;
        break;
      } else {
        unverifiedCandidates.push({
          vehicleType: check.observedVehicleTypes[0] || firstTransit?.vehicleType || null,
          agencyName: check.observedAgency || firstTransit?.agencyName || null,
          lineName: check.observedLine || firstTransit?.lineName || firstTransit?.lineShortName || null,
          departureStop: firstTransit?.departureStop || null,
          arrivalStop: firstTransit?.arrivalStop || null,
          distanceMeters: c.totalDistanceMeters,
          missingEvidence: check.missingEvidence,
        });
        if (!svcReason) {
          svcReason = check.reason;
          svcMissing = check.missingEvidence;
          svcEvidence = check.evidenceMatched;
          verificationMethod = check.verificationMethod || 'SERVICE_UNVERIFIED';
          evidenceSource = check.evidenceSource || null;
          lineId = check.lineId ?? null;
          stationIds = check.stationIds;
          providerEvidence = check.providerEvidence ?? null;
          registryEvidence = check.registryEvidence ?? null;
          verificationTimestamp = check.verificationTimestamp ?? new Date().toISOString();
          observedAgency = check.observedAgency;
          observedLine = check.observedLine;
          vehicleTypeObserved = check.observedVehicleTypes[0] || firstTransit?.vehicleType || null;
          departureStopObserved = firstTransit?.departureStop || null;
          arrivalStopObserved = firstTransit?.arrivalStop || null;
        }
      }
    } else {
      chosen = c;
      verificationMethod = 'NOT_APPLICABLE';
      evidenceSource = resultSource === 'DRY_RUN_MOCK' ? 'DRY_RUN_MOCK' : 'GOOGLE_ROUTES_API_V2';
      verificationTimestamp = new Date().toISOString();
      break;
    }
  }

  if (!chosen && sortedByDist.length > 0 && segPlan.requiresServiceVerification) {
    chosen = sortedByDist[0];
    svcStatus = 'SERVICE_UNVERIFIED';
    svcTier = 'SERVICE_UNVERIFIED';
    verificationMethod = 'SERVICE_UNVERIFIED';
  }

  if (!chosen || chosen.totalDistanceMeters === null) {
    return {
      segment: {
        segmentIndex: segPlan.segmentIndex,
        rawModeText: segPlan.rawSegmentText,
        canonicalModeId: segPlan.canonicalModeId,
        segmentRole: segPlan.segmentRole,
        granularRole: segPlan.granularRole,
        serviceCategory: segPlan.serviceCategory,
        serviceId: segPlan.serviceId,
        serviceNameObserved: null,
        agencyNameObserved: observedAgency,
        lineNameObserved: observedLine,
        vehicleTypeObserved,
        departureStopObserved,
        arrivalStopObserved,
        originLabel: segOrigin.displayName,
        originPlaceId: segOrigin.placeId,
        originLat: segOrigin.lat,
        originLng: segOrigin.lng,
        destinationLabel: segDest.displayName,
        destinationPlaceId: segDest.placeId,
        destinationLat: segDest.lat,
        destinationLng: segDest.lng,
        distanceMeters: null,
        walkingAccessMeters: null,
        transitDistanceMeters: null,
        durationSeconds: null,
        source: resultSource,
        serviceVerificationStatus: svcStatus,
        serviceVerificationTier: svcTier,
        serviceVerificationReason: svcReason,
        serviceVerificationEvidence: svcEvidence,
        serviceMissingEvidence: svcMissing,
        verificationMethod,
        evidenceSource,
        lineId,
        stationIds,
        providerEvidence,
        registryEvidence,
        verificationTimestamp,
        modeEvidence: 'REPORTED',
        isInferredAccess: false,
        transferVerificationStatus: transferStatus,
        hubVerificationTier,
        hubCoordinateSource,
        transferHubName,
        transferNote,
        cacheHitSource: resultSource === 'DRY_RUN_MOCK' ? 'DRY_RUN_MOCK' : 'GOOGLE_MAPS_LIVE',
        unverifiedCandidateEvidence: unverifiedCandidates,
        status: 'INCOMPLETE',
        errorMessage: `Provider tidak mengembalikan jarak jaringan untuk segmen ${segPlan.segmentIndex}.`,
      },
      physicalRequests: res.physicalRequests,
      billableElements: res.billableElements,
    };
  }

  const segTotal = Math.round(chosen.totalDistanceMeters);
  const segTransit = segPlan.isTransit ? (chosen.transitDistanceMeters ?? segTotal) : 0;
  const segWalk = chosen.walkingDistanceMeters ?? 0;
  const segDur = chosen.durationSeconds;
  const segFailedUnverified =
    segPlan.requiresServiceVerification && svcStatus === 'SERVICE_UNVERIFIED';

  const builtSeg: RouteSegmentResult = {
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
    vehicleTypeObserved,
    departureStopObserved,
    arrivalStopObserved,
    originLabel: segOrigin.displayName,
    originPlaceId: segOrigin.placeId,
    originLat: segOrigin.lat,
    originLng: segOrigin.lng,
    destinationLabel: segDest.displayName,
    destinationPlaceId: segDest.placeId,
    destinationLat: segDest.lat,
    destinationLng: segDest.lng,
    distanceMeters: segFailedUnverified ? null : segTotal,
    walkingAccessMeters: segFailedUnverified ? null : segWalk,
    transitDistanceMeters: segFailedUnverified ? null : segTransit,
    durationSeconds: segFailedUnverified ? null : segDur,
    source: resultSource,
    serviceVerificationStatus: svcStatus,
    serviceVerificationTier: svcTier,
    serviceVerificationReason: svcReason,
    serviceVerificationEvidence: svcEvidence,
    serviceMissingEvidence: svcMissing,
    verificationMethod,
    evidenceSource,
    lineId,
    stationIds,
    providerEvidence,
    registryEvidence,
    verificationTimestamp,
    modeEvidence: 'REPORTED',
    isInferredAccess: false,
    transferVerificationStatus: transferStatus,
    hubVerificationTier,
    hubCoordinateSource,
    transferHubName,
    transferNote,
    cacheHitSource: resultSource === 'DRY_RUN_MOCK' ? 'DRY_RUN_MOCK' : 'GOOGLE_MAPS_LIVE',
    unverifiedCandidateEvidence: unverifiedCandidates.length > 0 ? unverifiedCandidates : undefined,
    status: segFailedUnverified ? 'FAILED' : 'COMPLETED',
    errorMessage: segFailedUnverified
      ? svcReason || `Layanan transit segmen ${segPlan.segmentIndex} belum terverifikasi (SERVICE_UNVERIFIED).`
      : null,
  };

  let cacheEntry: SegmentCacheEntry | undefined;
  if (
    resultSource !== 'DRY_RUN_MOCK' &&
    builtSeg.status === 'COMPLETED' &&
    builtSeg.distanceMeters !== null &&
    builtSeg.distanceMeters > 0 &&
    svcStatus !== 'SERVICE_UNVERIFIED'
  ) {
    const nowIso = new Date().toISOString();
    cacheEntry = {
      segmentFingerprint: segFp,
      originKey: buildSegmentPlaceKey(segOrigin),
      destinationKey: buildSegmentPlaceKey(segDest),
      canonicalModeId: segPlan.canonicalModeId,
      serviceId: segPlan.serviceId,
      departureProfileKey,
      algorithmVersion: ALGORITHM_VERSION,
      transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
      source: 'GOOGLE_MAPS_LIVE',
      calculatedAt: nowIso,
      expiresAt: computeCacheExpiryIso(nowIso),
      segment: builtSeg,
      candidateObservedSteps: chosen.observedSteps,
    };
  }

  return {
    segment: builtSeg,
    observedSteps: chosen.observedSteps,
    cacheEntry,
    physicalRequests: res.physicalRequests,
    billableElements: res.billableElements,
  };
}

function buildPlaceFromKrlStation(
  station: NonNullable<ReturnType<typeof resolveKrlStation>>,
  nowIso: string,
  expIso: string,
  idPrefix = 'krl_station_'
): CanonicalPlace {
  return {
    placeId: station.placeId || `${idPrefix}${station.stationId}`,
    displayName: station.name,
    formattedAddress: `${station.name}, Jabodetabek, Indonesia`,
    lat: station.lat,
    lng: station.lng,
    precision: 'PLACE_SPECIFIC',
    source: 'ADMIN_REGISTRY_PENDING_API',
    retrievedAt: nowIso,
    expiresAt: expIso,
  };
}

async function decomposeMultiLegKrlSegment(params: {
  baseSegment: RouteSegmentResult;
  observedSteps?: RouteCandidateInput['observedSteps'];
  segPlan: ModeSegmentPlan;
  segOrigin: CanonicalPlace;
  segDest: CanonicalPlace;
  gateway: RouteProviderGateway;
  geoResolution: GeographicResolution;
  departureProfile: DepartureTimeProfile;
  departureProfileKey: string;
  resultSource: 'GOOGLE_MAPS_LIVE' | 'API' | 'DRY_RUN_MOCK';
  routeGroupId?: string;
  segmentCache?: Record<string, SegmentCacheEntry>;
}): Promise<{
  segments: RouteSegmentResult[];
  newlyComputedCacheEntries: SegmentCacheEntry[];
  physicalRequests: number;
  billableElements: number;
}> {
  const {
    baseSegment,
    observedSteps,
    segPlan,
    segOrigin,
    segDest,
    gateway,
    geoResolution,
    departureProfile,
    departureProfileKey,
    resultSource,
    routeGroupId,
    segmentCache,
  } = params;

  if (
    segPlan.canonicalModeId !== 'KRL_COMMUTER' ||
    baseSegment.status !== 'COMPLETED' ||
    baseSegment.distanceMeters === null ||
    baseSegment.distanceMeters <= 0
  ) {
    return {
      segments: [baseSegment],
      newlyComputedCacheEntries: [],
      physicalRequests: 0,
      billableElements: 0,
    };
  }

  const nowIso = new Date().toISOString();
  const expIso = computeCacheExpiryIso(nowIso);
  const steps = observedSteps || [];
  const transitStepIndices: number[] = [];
  for (let idx = 0; idx < steps.length; idx++) {
    if (steps[idx].travelMode === 'TRANSIT' && (steps[idx].distanceMeters ?? 0) > 0) {
      transitStepIndices.push(idx);
    }
  }

  // Case A: Provider already returned >= 2 sequential KRL transit steps (e.g., Tigaraksa -> Tanah Abang -> Duri -> Grogol)
  if (transitStepIndices.length >= 2) {
    const legWalkMeters: number[] = transitStepIndices.map(() => 0);
    for (let sIdx = 0; sIdx < steps.length; sIdx++) {
      const st = steps[sIdx];
      if (st.travelMode !== 'TRANSIT' && (st.distanceMeters ?? 0) > 0) {
        const w = Math.round(st.distanceMeters || 0);
        // Assign walk before first transit step to leg 0; intra-station transfer walks to next transit leg; trailing walk to last leg
        let targetLeg = transitStepIndices.length - 1;
        for (let t = 0; t < transitStepIndices.length; t++) {
          if (sIdx < transitStepIndices[t]) {
            targetLeg = t;
            break;
          }
        }
        legWalkMeters[targetLeg] += w;
      }
    }

    const rawTransitMeters = transitStepIndices.map((sIdx) =>
      Math.max(1, Math.round(steps[sIdx].distanceMeters || 0))
    );
    const totalProviderDist = Math.round(baseSegment.distanceMeters);
    const rawLegsSum = rawTransitMeters.reduce(
      (acc, m, idx) => acc + m + legWalkMeters[idx],
      0
    );
    const delta = totalProviderDist - rawLegsSum;
    if (delta !== 0) {
      rawTransitMeters[0] = Math.max(1, rawTransitMeters[0] + delta);
    }

    const totalBaseDuration = baseSegment.durationSeconds ?? 0;
    const decomposed: RouteSegmentResult[] = [];
    let runningOrigin = segOrigin;

    for (let k = 0; k < transitStepIndices.length; k++) {
      const step = steps[transitStepIndices[k]];
      const isLastLeg = k === transitStepIndices.length - 1;
      const toStation = resolveKrlStation(step.arrivalStop);
      const legDest: CanonicalPlace = isLastLeg
        ? segDest
        : toStation
          ? buildPlaceFromKrlStation(toStation, nowIso, expIso)
          : {
              placeId: `krl_stop_${k}_${(step.arrivalStop || 'stop').toLowerCase().replace(/\W+/g, '_')}`,
              displayName: step.arrivalStop || `Stasiun Transit ${k + 1}`,
              formattedAddress: `${step.arrivalStop || 'Stasiun KRL'}, Jabodetabek`,
              lat: segDest.lat,
              lng: segDest.lng,
              precision: 'PLACE_SPECIFIC',
              source: 'ADMIN_REGISTRY_PENDING_API',
              retrievedAt: nowIso,
              expiresAt: expIso,
            };

      const check = verifyTransitServiceEvidence({
        expectedModeId: 'KRL_COMMUTER',
        observedSteps: [step],
      });
      const tMeters = rawTransitMeters[k];
      const wMeters = legWalkMeters[k];
      const dMeters = tMeters + wMeters;
      const legDuration =
        totalBaseDuration > 0
          ? Math.max(60, Math.round((totalBaseDuration * dMeters) / Math.max(1, totalProviderDist)))
          : null;

      decomposed.push({
        segmentIndex: segPlan.segmentIndex + k,
        rawModeText:
          k === 0
            ? `${segPlan.rawSegmentText} (${check.observedLine || step.lineName || 'Segmen 1'})`
            : `Transfer KRL (${check.observedLine || step.lineName || 'Lanjutan'})`,
        canonicalModeId: 'KRL_COMMUTER',
        segmentRole: k === 0 || isLastLeg ? 'MAIN_MODE' : 'TRANSFER_MODE',
        granularRole: k === 0 || isLastLeg ? 'PUBLIC_TRANSPORT_TRUNK' : 'PUBLIC_TRANSPORT_TRANSFER',
        serviceCategory: segPlan.serviceCategory,
        serviceId: segPlan.serviceId,
        serviceNameObserved: check.observedLine || step.lineName || 'KRL Commuter Line',
        agencyNameObserved: check.observedAgency || step.agencyName || baseSegment.agencyNameObserved,
        lineNameObserved: check.observedLine || step.lineName || step.lineShortName || null,
        vehicleTypeObserved: check.observedVehicleTypes[0] || step.vehicleType || 'COMMUTER_TRAIN',
        departureStopObserved: step.departureStop || runningOrigin.displayName,
        arrivalStopObserved: step.arrivalStop || legDest.displayName,
        originLabel: runningOrigin.displayName,
        originPlaceId: runningOrigin.placeId,
        originLat: runningOrigin.lat,
        originLng: runningOrigin.lng,
        destinationLabel: legDest.displayName,
        destinationPlaceId: legDest.placeId,
        destinationLat: legDest.lat,
        destinationLng: legDest.lng,
        distanceMeters: dMeters,
        walkingAccessMeters: wMeters,
        transitDistanceMeters: tMeters,
        durationSeconds: legDuration,
        source: baseSegment.source,
        serviceVerificationStatus: check.verified ? 'VERIFIED' : baseSegment.serviceVerificationStatus,
        serviceVerificationTier: check.verified ? check.tier : baseSegment.serviceVerificationTier,
        serviceVerificationReason: check.reason,
        serviceVerificationEvidence: check.evidenceMatched,
        serviceMissingEvidence: check.missingEvidence,
        verificationMethod: check.verificationMethod || baseSegment.verificationMethod || 'PROVIDER_OPERATOR',
        evidenceSource: check.evidenceSource || baseSegment.evidenceSource,
        lineId: check.lineId ?? baseSegment.lineId ?? null,
        stationIds: check.stationIds,
        providerEvidence: check.providerEvidence ?? null,
        registryEvidence: check.registryEvidence ?? null,
        verificationTimestamp: check.verificationTimestamp ?? nowIso,
        modeEvidence: k === 0 ? 'REPORTED' : 'INFERRED_TRANSFER',
        isInferredAccess: false,
        transferVerificationStatus: isLastLeg ? baseSegment.transferVerificationStatus : 'VERIFIED_TRANSFER',
        hubVerificationTier: isLastLeg ? baseSegment.hubVerificationTier : 'VERIFIED_REGISTRY_HUB',
        hubCoordinateSource: isLastLeg ? baseSegment.hubCoordinateSource : 'JABODETABEK_KRL_TOPOLOGY_GRAPH',
        transferHubName: isLastLeg ? baseSegment.transferHubName : legDest.displayName,
        transferNote: isLastLeg
          ? baseSegment.transferNote
          : `Transfer antar-jalur KRL terverifikasi di ${legDest.displayName}.`,
        cacheHitSource: baseSegment.cacheHitSource,
        status: 'COMPLETED',
        errorMessage: null,
      });

      runningOrigin = legDest;
    }

    return {
      segments: decomposed,
      newlyComputedCacheEntries: [],
      physicalRequests: 0,
      billableElements: 0,
    };
  }

  // Case B: Provider returned only 1 KRL step that terminated early at an interchange (e.g. Tanah Abang or Duri)
  const arrStop = baseSegment.arrivalStopObserved;
  const arrSt = resolveKrlStation(arrStop);
  const targetDestSt = resolveKrlStation(segDest.displayName);
  if (
    arrSt &&
    targetDestSt &&
    arrSt.stationId !== targetDestSt.stationId &&
    computeGeodesicMeters(arrSt.lat, arrSt.lng, targetDestSt.lat, targetDestSt.lng) > 500
  ) {
    const remainingPaths = findKrlNetworkPaths({
      originStationId: arrSt.stationId,
      destinationStationId: targetDestSt.stationId,
      maxPaths: 1,
    });
    const remPath = remainingPaths[0];
    if (remPath && remPath.legs.length >= 1) {
      const legsOut: RouteSegmentResult[] = [];
      const arrPlace = buildPlaceFromKrlStation(arrSt, nowIso, expIso);
      legsOut.push({
        ...baseSegment,
        destinationLabel: arrPlace.displayName,
        destinationPlaceId: arrPlace.placeId,
        destinationLat: arrPlace.lat,
        destinationLng: arrPlace.lng,
        transferVerificationStatus: 'VERIFIED_TRANSFER',
        hubVerificationTier: 'VERIFIED_REGISTRY_HUB',
        hubCoordinateSource: 'JABODETABEK_KRL_TOPOLOGY_GRAPH',
        transferHubName: arrPlace.displayName,
        transferNote: `Transfer lanjutan KRL di ${arrPlace.displayName}.`,
        modeEvidence: 'REPORTED',
      });

      let curFrom = arrPlace;
      let extraPhys = 0;
      let extraBill = 0;
      const newCaches: SegmentCacheEntry[] = [];

      for (let r = 0; r < remPath.legs.length; r++) {
        const leg = remPath.legs[r];
        const isLastRem = r === remPath.legs.length - 1;
        const toSt = resolveKrlStation(leg.toStationId);
        const curTo = isLastRem || !toSt ? segDest : buildPlaceFromKrlStation(toSt, nowIso, expIso);
        const legPlan: ModeSegmentPlan = {
          ...segPlan,
          segmentIndex: segPlan.segmentIndex + 1 + r,
          rawSegmentText: `Transfer KRL (${leg.lineName})`,
          segmentRole: isLastRem ? 'MAIN_MODE' : 'TRANSFER_MODE',
          granularRole: isLastRem ? 'PUBLIC_TRANSPORT_TRUNK' : 'PUBLIC_TRANSPORT_TRANSFER',
        };
        const legRes = await computeOrLoadSingleSegment({
          gateway,
          segPlan: legPlan,
          segOrigin: curFrom,
          segDest: curTo,
          geoResolution,
          departureProfile,
          departureProfileKey,
          resultSource,
          routeGroupId,
          segmentCache,
          transferStatus: isLastRem ? baseSegment.transferVerificationStatus : 'VERIFIED_TRANSFER',
          transferHubName: isLastRem ? baseSegment.transferHubName : curTo.displayName,
          transferNote: isLastRem ? baseSegment.transferNote : `Transfer KRL di ${curTo.displayName}.`,
          hubVerificationTier: isLastRem
            ? baseSegment.hubVerificationTier ?? 'NOT_APPLICABLE'
            : 'VERIFIED_REGISTRY_HUB',
          hubCoordinateSource: isLastRem
            ? baseSegment.hubCoordinateSource ?? null
            : 'JABODETABEK_KRL_TOPOLOGY_GRAPH',
          expandKrlNetworkGraph: false,
        });
        extraPhys += legRes.physicalRequests;
        extraBill += legRes.billableElements;
        if (legRes.cacheEntry) newCaches.push(legRes.cacheEntry);
        legsOut.push({
          ...legRes.segment,
          modeEvidence: 'INFERRED_TRANSFER',
          lineId: legRes.segment.lineId || leg.lineId,
          stationIds: legRes.segment.stationIds || [leg.fromStationId, leg.toStationId],
        });
        if (legRes.segment.status !== 'COMPLETED') break;
        curFrom = curTo;
      }

      return {
        segments: legsOut,
        newlyComputedCacheEntries: newCaches,
        physicalRequests: extraPhys,
        billableElements: extraBill,
      };
    }
  }

  return {
    segments: [baseSegment],
    newlyComputedCacheEntries: [],
    physicalRequests: 0,
    billableElements: 0,
  };
}

async function reconstructLastMileAccess(params: {
  gateway: RouteProviderGateway;
  originHub: CanonicalPlace;
  destination: CanonicalPlace;
  segmentIndex: number;
  geoResolution: GeographicResolution;
  departureProfile: DepartureTimeProfile;
  departureProfileKey: string;
  resultSource: 'GOOGLE_MAPS_LIVE' | 'API' | 'DRY_RUN_MOCK';
  routeGroupId?: string;
  segmentCache?: Record<string, SegmentCacheEntry>;
}): Promise<{
  segment: RouteSegmentResult | null;
  lastMileDetails: LastMileReconstructionDetails | null;
  cacheEntry?: SegmentCacheEntry;
  physicalRequests: number;
  billableElements: number;
}> {
  const {
    gateway,
    originHub,
    destination,
    segmentIndex,
    geoResolution,
    departureProfile,
    departureProfileKey,
    resultSource,
    routeGroupId,
    segmentCache,
  } = params;

  const candidateSpecs: Array<{
    canonicalModeId: CanonicalModeId;
    label: string;
    travelMode: ProviderTravelMode;
    serviceCategory: ModeSegmentPlan['serviceCategory'];
    serviceId: string;
    isTransit: boolean;
    requiresServiceVerification: boolean;
    maxAcceptableMeters: number;
  }> = [
    {
      canonicalModeId: 'JALAN_KAKI',
      label: 'Jalan Kaki',
      travelMode: 'WALK',
      serviceCategory: 'NON_BERMOTOR',
      serviceId: 'jalan_kaki',
      isTransit: false,
      requiresServiceVerification: false,
      maxAcceptableMeters: 2200,
    },
    {
      canonicalModeId: 'TRANSJAKARTA',
      label: 'TransJakarta / Angkutan Pengumpan',
      travelMode: 'TRANSIT',
      serviceCategory: 'BUS_TRANSIT',
      serviceId: 'transjakarta',
      isTransit: true,
      requiresServiceVerification: true,
      maxAcceptableMeters: 15000,
    },
    {
      canonicalModeId: 'OJOL_MOTOR',
      label: 'Sepeda Motor / Ojek Online',
      travelMode: 'TWO_WHEELER',
      serviceCategory: 'OJEK_ONLINE',
      serviceId: 'ojol_motor',
      isTransit: false,
      requiresServiceVerification: false,
      maxAcceptableMeters: 20000,
    },
  ];

  const evaluated: Array<{
    option: LastMileCandidateOption;
    segment?: RouteSegmentResult;
    cacheEntry?: SegmentCacheEntry;
  }> = [];

  let totalPhys = 0;
  let totalBill = 0;

  for (const spec of candidateSpecs) {
    const plan: ModeSegmentPlan = {
      segmentIndex,
      rawSegmentText: `${spec.label} (Inferred Last-Mile)`,
      canonicalModeId: spec.canonicalModeId,
      canonicalLabel: spec.label,
      providerTravelMode: spec.travelMode,
      segmentRole: 'EGRESS_MODE',
      granularRole: spec.isTransit ? 'PUBLIC_TRANSPORT_TRANSFER' : 'PRIVATE_EGRESS',
      serviceCategory: spec.serviceCategory,
      serviceId: spec.serviceId,
      isTransit: spec.isTransit,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: spec.requiresServiceVerification,
      unselectedPipeAlternatives: [],
    };

    try {
      const res = await computeOrLoadSingleSegment({
        gateway,
        segPlan: plan,
        segOrigin: originHub,
        segDest: destination,
        geoResolution,
        departureProfile,
        departureProfileKey,
        resultSource,
        routeGroupId,
        segmentCache,
        transferStatus: 'NOT_APPLICABLE',
        transferHubName: null,
        transferNote: null,
        hubVerificationTier: 'NOT_APPLICABLE',
        hubCoordinateSource: null,
        expandKrlNetworkGraph: false,
      });
      totalPhys += res.physicalRequests;
      totalBill += res.billableElements;

      const dMeters = res.segment.distanceMeters;
      const dSecs = res.segment.durationSeconds;
      const verifiedOk =
        res.segment.status === 'COMPLETED' &&
        dMeters !== null &&
        dMeters > 0 &&
        (!spec.requiresServiceVerification || res.segment.serviceVerificationStatus !== 'SERVICE_UNVERIFIED');
      const withinRange = dMeters !== null && dMeters <= spec.maxAcceptableMeters;
      const feasible = verifiedOk && withinRange;

      let rejectionReason: string | null = null;
      if (!verifiedOk) {
        rejectionReason =
          res.segment.serviceVerificationStatus === 'SERVICE_UNVERIFIED'
            ? res.segment.serviceVerificationReason || 'Layanan transit last-mile tidak terverifikasi.'
            : res.segment.errorMessage || 'Rute kandidat last-mile tidak ditemukan.';
      } else if (!withinRange) {
        rejectionReason = `Jarak ${spec.label} (${((dMeters || 0) / 1000).toFixed(2)} km) melebihi ambang wajar last-mile (${(spec.maxAcceptableMeters / 1000).toFixed(1)} km).`;
      }

      const optEvSource =
        resultSource === 'DRY_RUN_MOCK'
          ? 'INFERRED_LAST_MILE(DRY_RUN_MOCK)'
          : res.segment.cacheHitSource === 'SEGMENT_CACHE'
            ? 'INFERRED_LAST_MILE(SEGMENT_CACHE)'
            : 'INFERRED_LAST_MILE(GOOGLE_ROUTES_API_V2)';

      evaluated.push({
        option: {
          modeId: spec.canonicalModeId,
          modeLabel: spec.label,
          providerTravelMode: spec.travelMode,
          distanceMeters: dMeters,
          distanceKm: metersToKm2Decimals(dMeters),
          durationSeconds: dSecs,
          durationMinutes: dSecs ? Math.round((dSecs / 60) * 10) / 10 : null,
          evidenceSource: optEvSource,
          feasible,
          verified: verifiedOk,
          selected: false,
          verificationStatus: spec.requiresServiceVerification
            ? res.segment.serviceVerificationStatus
            : feasible
              ? 'INFERRED_LAST_MILE_VERIFIED'
              : 'REJECTED',
          rejectionReason,
        },
        segment: feasible ? res.segment : undefined,
        cacheEntry: feasible ? res.cacheEntry : undefined,
      });
    } catch (err) {
      if (err instanceof ProviderGatewayError && err.pauseBatchImmediately) {
        throw err;
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      evaluated.push({
        option: {
          modeId: spec.canonicalModeId,
          modeLabel: spec.label,
          providerTravelMode: spec.travelMode,
          distanceMeters: null,
          distanceKm: null,
          durationSeconds: null,
          durationMinutes: null,
          evidenceSource: 'PROVIDER_UNAVAILABLE',
          feasible: false,
          verified: false,
          selected: false,
          verificationStatus: 'PROVIDER_UNAVAILABLE',
          rejectionReason: scrubSensitiveText(errMsg),
        },
      });
    }
  }

  const feasibleRuns = evaluated
    .filter((e) => e.option.feasible && e.segment && (e.segment.distanceMeters ?? 0) > 0)
    .sort((a, b) => (a.option.distanceMeters ?? Infinity) - (b.option.distanceMeters ?? Infinity));

  const winner = feasibleRuns[0];
  if (!winner || !winner.segment || winner.option.distanceMeters === null) {
    return {
      segment: null,
      lastMileDetails: null,
      physicalRequests: totalPhys,
      billableElements: totalBill,
    };
  }

  winner.option.selected = true;
  const distanceKm = metersToKm2Decimals(winner.option.distanceMeters) ?? 0;
  const durationMinutes = winner.option.durationMinutes;
  const evSource = winner.option.evidenceSource;

  const lastMileDetails: LastMileReconstructionDetails = {
    candidateLastMileModes: evaluated.map((e) => e.option),
    selectedLastMileMode: winner.option.modeLabel,
    selectedModeId: winner.option.modeId,
    distanceKm,
    durationMinutes,
    evidenceSource: evSource,
    inferenceReason: `Responden tidak menuliskan moda akses terakhir; sistem merekonstruksi segmen ${originHub.displayName} → ${destination.displayName} dan memilih ${winner.option.modeLabel} (${distanceKm.toFixed(2)} km) sebagai koneksi terverifikasi terpendek.`,
    verificationStatus: 'INFERRED_LAST_MILE',
    alternatives: evaluated
      .filter((e) => e !== winner)
      .map((e) => e.option),
  };

  const finalLastMileSeg: RouteSegmentResult = {
    ...winner.segment,
    segmentIndex,
    rawModeText: `${winner.option.modeLabel} [Last-Mile Otomatis]`,
    segmentRole: 'EGRESS_MODE',
    verificationMethod: 'INFERRED_LAST_MILE',
    evidenceSource: evSource,
    modeEvidence: 'INFERRED_LAST_MILE',
    isInferredAccess: true,
    lastMileDetails,
  };

  return {
    segment: finalLastMileSeg,
    lastMileDetails,
    cacheEntry: winner.cacheEntry,
    physicalRequests: totalPhys,
    billableElements: totalBill,
  };
}

/**
 * Executes an ordered multimodal sequence segment-by-segment, preserving already
 * completed segments so pause/resume NEVER re-runs finished segments.
 * Verifies transit service evidence & inter-segment transfer hubs strictly.
 * Evaluates multiple origin-side transit access hub candidates (e.g., Tigaraksa vs Cikoya vs Daru)
 * and KRL network graph transfers (Tigaraksa -> Tanah Abang -> Duri -> Grogol) + automatic last-mile.
 */
export async function executeMultimodalSequence(params: {
  gateway: RouteProviderGateway;
  origin: CanonicalPlace;
  destination: CanonicalPlace;
  modePlan: RespondentModePlan;
  geoResolution: GeographicResolution;
  departureProfile: DepartureTimeProfile;
  existingCompletedSegments?: RouteSegmentResult[];
  segmentCache?: Record<string, SegmentCacheEntry>;
  resultSource: 'GOOGLE_MAPS_LIVE' | 'API' | 'DRY_RUN_MOCK';
  routeGroupId?: string;
  onSegmentCompleted?: (
    segmentsSoFar: RouteSegmentResult[],
    newCacheEntries?: SegmentCacheEntry[]
  ) => Promise<void> | void;
}): Promise<{
  candidate: RouteCandidateInput;
  segments: RouteSegmentResult[];
  evaluatedHubCandidates: EvaluatedHubCandidateRecord[];
  newlyComputedCacheEntries: SegmentCacheEntry[];
  destinationStationSelectionReason: string | null;
  physicalRequests: number;
  billableElements: number;
}> {
  const {gateway, origin, destination, modePlan, geoResolution, departureProfile, segmentCache} = params;
  const departureProfileKey = buildDepartureProfileKey(departureProfile);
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
  const evaluatedHubCandidates: EvaluatedHubCandidateRecord[] = [];
  const newlyComputedCacheEntries: SegmentCacheEntry[] = [];
  let destinationStationSelectionReason: string | null = null;
  let physicalRequests = 0;
  let billableElements = 0;

  let currentOrigin = origin;

  for (let i = 0; i < modePlan.segments.length; i++) {
    const segPlan = modePlan.segments[i];
    const nextSegPlan = i + 1 < modePlan.segments.length ? modePlan.segments[i + 1] : null;

    // Resume optimization: if this segment already completed earlier (and not DRY_RUN_MOCK),
    // reuse its endpoint and skip provider call completely!
    const cachedSeg = existingMap.get(segPlan.segmentIndex);
    if (cachedSeg) {
      builtSegments.push({
        ...cachedSeg,
        segmentRole: cachedSeg.segmentRole ?? segPlan.segmentRole,
        granularRole: cachedSeg.granularRole ?? segPlan.granularRole,
        serviceCategory: cachedSeg.serviceCategory ?? segPlan.serviceCategory,
        cacheHitSource: cachedSeg.cacheHitSource || 'INDEXEDDB_RESULT',
      });
      if (
        cachedSeg.destinationLat !== null &&
        cachedSeg.destinationLat !== undefined &&
        cachedSeg.destinationLng !== null &&
        cachedSeg.destinationLng !== undefined
      ) {
        currentOrigin = {
          placeId: cachedSeg.destinationPlaceId || `resumed_hub_${segPlan.segmentIndex}`,
          displayName: cachedSeg.destinationLabel,
          formattedAddress: cachedSeg.destinationLabel,
          lat: cachedSeg.destinationLat,
          lng: cachedSeg.destinationLng,
          precision: 'PLACE_SPECIFIC',
          source: 'ADMIN_REGISTRY_PENDING_API',
          retrievedAt: new Date().toISOString(),
          expiresAt: computeCacheExpiryIso(),
        };
      }
      continue;
    }

    // BAGIAN 3 — Multi-candidate origin-access hub evaluation (e.g., Motor -> KRL from Kabupaten Tangerang)
    if (
      segPlan.segmentRole === 'ACCESS_FEEDER' &&
      nextSegPlan &&
      nextSegPlan.isTransit &&
      !existingMap.has(nextSegPlan.segmentIndex) &&
      !forceUnverifiedTransfer
    ) {
      const nowIso = new Date().toISOString();
      const expIso = computeCacheExpiryIso(nowIso);
      const afterNextSegPlan = i + 2 < modePlan.segments.length ? modePlan.segments[i + 2] : null;
      const afterNextAnchor = afterNextSegPlan
        ? selectVerifiedTransferHubForPair(
            nextSegPlan,
            afterNextSegPlan,
            currentOrigin,
            destination,
            forceUnverifiedTransfer
          )
        : null;

      const hubCandidates = selectOriginAccessHubCandidates({
        origin: currentOrigin,
        destination,
        targetTransitModeId: nextSegPlan.canonicalModeId,
        nowIso,
        expIso,
        maxCandidates: 3,
        excludeHubNear: afterNextAnchor?.place || null,
      });

      if (hubCandidates.length > 0) {
        let resolvedKrlDestCandidates: ReturnType<typeof findDestinationKrlStationCandidates> = [];
        let krlTargetDestPlace: CanonicalPlace | null = null;
        if (!afterNextSegPlan && nextSegPlan.canonicalModeId === 'KRL_COMMUTER') {
          resolvedKrlDestCandidates = findDestinationKrlStationCandidates({
            destination,
            maxCandidates: 3,
          });
          if (resolvedKrlDestCandidates[0]) {
            const bestDest = resolvedKrlDestCandidates[0];
            krlTargetDestPlace = buildPlaceFromKrlStation(bestDest.station, nowIso, expIso, 'hub_dest_');
            const altText = resolvedKrlDestCandidates
              .slice(1)
              .map((c) => `${c.station.name} (~${c.geodesicToDestinationMeters} m)`)
              .join(', ');
            destinationStationSelectionReason =
              `${bestDest.station.name} dipilih sebagai stasiun tujuan KRL optimal menuju ${destination.displayName} ` +
              `(jarak ke kampus ~${bestDest.geodesicToDestinationMeters} m via Commuter Line Tangerang)` +
              (altText ? `; lebih dekat daripada ${altText} serta menghindari penghentian prematur di Tanah Abang/Duri.` : '.');
          }
        }

        const evalRuns: Array<{
          hub: CanonicalTransferAnchor;
          seg1: RouteSegmentResult;
          seg2: RouteSegmentResult;
          seg2ObservedSteps?: RouteCandidateInput['observedSteps'];
          seg1Cache?: SegmentCacheEntry;
          seg2Cache?: SegmentCacheEntry;
          segNextDest: CanonicalPlace | null;
          totalMeters: number | null;
          compliantAndVerified: boolean;
          hubTier: HubVerificationTier;
          rejectionReason: string | null;
        }> = [];

        for (const hubAnchor of hubCandidates) {
          const transferCheck1 = verifyInterSegmentTransfer({
            fromModeId: segPlan.canonicalModeId,
            toModeId: nextSegPlan.canonicalModeId,
            transferHubName: hubAnchor.hubName,
            hubLat: hubAnchor.place.lat,
            hubLng: hubAnchor.place.lng,
            hubCoordinateSource: hubAnchor.coordinateSource,
            fromIsTransit: segPlan.isTransit,
            toIsTransit: nextSegPlan.isTransit,
          });

          const res1 = await computeOrLoadSingleSegment({
            gateway,
            segPlan,
            segOrigin: currentOrigin,
            segDest: hubAnchor.place,
            geoResolution,
            departureProfile,
            departureProfileKey,
            resultSource: params.resultSource,
            routeGroupId: params.routeGroupId,
            segmentCache,
            transferStatus: transferCheck1.status,
            transferHubName: transferCheck1.hubName,
            transferNote: transferCheck1.reason,
            hubVerificationTier: transferCheck1.hubVerificationTier,
            hubCoordinateSource: transferCheck1.hubCoordinateSource,
            forceIncompleteIdx,
          });
          physicalRequests += res1.physicalRequests;
          billableElements += res1.billableElements;

          // Determine leg 2 destination
          let segNextDest: CanonicalPlace | null = krlTargetDestPlace || destination;
          let nextTransferStatus: RouteSegmentResult['transferVerificationStatus'] = 'NOT_APPLICABLE';
          let nextTransferHubName: string | null = null;
          let nextTransferNote: string | null = null;
          let nextHubTier: HubVerificationTier = 'NOT_APPLICABLE';
          let nextHubCoordSource: string | null = null;

          if (afterNextSegPlan) {
            const anchorNext = selectVerifiedTransferHubForPair(
              nextSegPlan,
              afterNextSegPlan,
              hubAnchor.place,
              destination,
              forceUnverifiedTransfer
            );
            const tcNext = verifyInterSegmentTransfer({
              fromModeId: nextSegPlan.canonicalModeId,
              toModeId: afterNextSegPlan.canonicalModeId,
              transferHubName: anchorNext?.hubName,
              hubLat: anchorNext?.place.lat,
              hubLng: anchorNext?.place.lng,
              hubCoordinateSource: anchorNext?.coordinateSource,
              fromIsTransit: nextSegPlan.isTransit,
              toIsTransit: afterNextSegPlan.isTransit,
            });
            nextTransferStatus = tcNext.status;
            nextTransferHubName = tcNext.hubName;
            nextTransferNote = tcNext.reason;
            nextHubTier = tcNext.hubVerificationTier;
            nextHubCoordSource = tcNext.hubCoordinateSource;
            segNextDest = anchorNext && tcNext.status === 'VERIFIED_TRANSFER' ? anchorNext.place : null;
          }

          let res2: Awaited<ReturnType<typeof computeOrLoadSingleSegment>>;
          if (!segNextDest) {
            res2 = {
              segment: {
                segmentIndex: nextSegPlan.segmentIndex,
                rawModeText: nextSegPlan.rawSegmentText,
                canonicalModeId: nextSegPlan.canonicalModeId,
                segmentRole: nextSegPlan.segmentRole,
                granularRole: nextSegPlan.granularRole,
                serviceCategory: nextSegPlan.serviceCategory,
                serviceId: nextSegPlan.serviceId,
                serviceNameObserved: null,
                agencyNameObserved: null,
                lineNameObserved: null,
                vehicleTypeObserved: null,
                departureStopObserved: null,
                arrivalStopObserved: null,
                originLabel: hubAnchor.place.displayName,
                originPlaceId: hubAnchor.place.placeId,
                originLat: hubAnchor.place.lat,
                originLng: hubAnchor.place.lng,
                destinationLabel: 'Simpul transfer belum terverifikasi',
                destinationPlaceId: null,
                destinationLat: null,
                destinationLng: null,
                distanceMeters: null,
                walkingAccessMeters: null,
                transitDistanceMeters: null,
                durationSeconds: null,
                source: params.resultSource,
                serviceVerificationStatus: nextSegPlan.requiresServiceVerification
                  ? 'SERVICE_UNVERIFIED'
                  : 'NOT_APPLICABLE',
                serviceVerificationTier: nextSegPlan.requiresServiceVerification
                  ? 'SERVICE_UNVERIFIED'
                  : 'NOT_APPLICABLE',
                verificationMethod: 'SERVICE_UNVERIFIED',
                modeEvidence: 'REPORTED',
                isInferredAccess: false,
                transferVerificationStatus: 'TRANSFER_BELUM_TERVERIFIKASI',
                hubVerificationTier: 'TRANSFER_UNVERIFIED',
                hubCoordinateSource: null,
                transferHubName: null,
                transferNote: nextTransferNote,
                status: 'INCOMPLETE',
                errorMessage: nextTransferNote || 'Simpul transfer berikutnya belum terverifikasi.',
              },
              physicalRequests: 0,
              billableElements: 0,
            };
          } else {
            try {
              res2 = await computeOrLoadSingleSegment({
                gateway,
                segPlan: nextSegPlan,
                segOrigin: hubAnchor.place,
                segDest: segNextDest,
                geoResolution,
                departureProfile,
                departureProfileKey,
                resultSource: params.resultSource,
                routeGroupId: params.routeGroupId,
                segmentCache,
                transferStatus: nextTransferStatus,
                transferHubName: nextTransferHubName,
                transferNote: nextTransferNote,
                hubVerificationTier: nextHubTier,
                hubCoordinateSource: nextHubCoordSource,
                forceIncompleteIdx,
                expandKrlNetworkGraph:
                  !afterNextSegPlan && nextSegPlan.canonicalModeId === 'KRL_COMMUTER',
              });
              physicalRequests += res2.physicalRequests;
              billableElements += res2.billableElements;
            } catch (seg2Err) {
              // Preserve completed leg 1 checkpoint immediately before batch pauses (IR-04)
              if (
                params.onSegmentCompleted &&
                params.resultSource !== 'DRY_RUN_MOCK' &&
                builtSegments.length === 0 &&
                res1.segment.status === 'COMPLETED' &&
                (res1.segment.distanceMeters ?? 0) > 0
              ) {
                const seg1Checkpoint: RouteSegmentResult = {
                  ...res1.segment,
                  hubVerificationTier: transferCheck1.hubVerificationTier,
                };
                const leg1Caches = res1.cacheEntry ? [res1.cacheEntry] : [];
                await params.onSegmentCompleted([seg1Checkpoint], leg1Caches);
              }
              throw seg2Err;
            }
          }

          // Upgrade hub tier if Google Maps departureStop confirms hub name
          const depStopLower = (res2.segment.departureStopObserved || '').toLowerCase();
          const hubShort = hubAnchor.hubName
            .toLowerCase()
            .replace(/^stasiun\s+(?:krl|mrt|lrt(?:\s+jabodebek|\s+jakarta)?)\s+/, '')
            .replace(/^halte\s+transjakarta\s+/, '')
            .replace(/\s*\(.*?\)/g, '')
            .trim();
          const providerConfirmedStop = Boolean(
            depStopLower && hubShort && (depStopLower.includes(hubShort) || hubShort.includes(depStopLower))
          );
          const resolvedHubTier: HubVerificationTier =
            transferCheck1.status !== 'VERIFIED_TRANSFER'
              ? 'TRANSFER_UNVERIFIED'
              : providerConfirmedStop
                ? 'VERIFIED_PROVIDER_ROUTE'
                : transferCheck1.hubVerificationTier;

          const seg1Ok =
            res1.segment.status === 'COMPLETED' &&
            res1.segment.distanceMeters !== null &&
            res1.segment.distanceMeters > 0;
          const seg2Ok =
            res2.segment.status === 'COMPLETED' &&
            res2.segment.distanceMeters !== null &&
            res2.segment.distanceMeters > 0 &&
            res2.segment.serviceVerificationStatus !== 'SERVICE_UNVERIFIED' &&
            res2.segment.transferVerificationStatus !== 'TRANSFER_BELUM_TERVERIFIKASI';
          const compliantAndVerified =
            seg1Ok && seg2Ok && transferCheck1.status === 'VERIFIED_TRANSFER';

          const totalMeters =
            res1.segment.distanceMeters !== null && res2.segment.distanceMeters !== null
              ? res1.segment.distanceMeters + res2.segment.distanceMeters
              : null;

          const rejectionReason = compliantAndVerified
            ? null
            : !seg1Ok
              ? res1.segment.errorMessage || 'Segmen pengumpan tidak lengkap'
              : transferCheck1.status !== 'VERIFIED_TRANSFER'
                ? transferCheck1.reason
                : res2.segment.serviceVerificationStatus === 'SERVICE_UNVERIFIED'
                  ? res2.segment.serviceVerificationReason || 'Layanan transit belum terverifikasi'
                  : res2.segment.errorMessage || 'Segmen transit tidak lengkap';

          evalRuns.push({
            hub: hubAnchor,
            seg1: {...res1.segment, hubVerificationTier: resolvedHubTier},
            seg2: res2.segment,
            seg2ObservedSteps: res2.observedSteps,
            seg1Cache: res1.cacheEntry,
            seg2Cache: res2.cacheEntry,
            segNextDest,
            totalMeters,
            compliantAndVerified,
            hubTier: resolvedHubTier,
            rejectionReason,
          });
        }

        // Choose shortest compliant & verified total network distance (feeder + trunk)
        const compliantRuns = evalRuns
          .filter((r) => r.compliantAndVerified && r.totalMeters !== null)
          .sort((a, b) => (a.totalMeters ?? Infinity) - (b.totalMeters ?? Infinity));

        const chosenRun =
          compliantRuns[0] ||
          evalRuns.find((r) => r.seg1.status === 'COMPLETED') ||
          evalRuns[0];

        // Persist segment cache entries for all verified segments computed across candidates
        for (const r of evalRuns) {
          if (r.seg1Cache) newlyComputedCacheEntries.push(r.seg1Cache);
          if (r.seg2Cache) newlyComputedCacheEntries.push(r.seg2Cache);
        }

        // Decompose chosen multi-leg KRL segment (e.g., Tigaraksa -> Tanah Abang -> Duri -> Grogol)
        let krlSegments: RouteSegmentResult[] = [chosenRun.seg2];
        if (
          nextSegPlan.canonicalModeId === 'KRL_COMMUTER' &&
          chosenRun.seg2.status === 'COMPLETED' &&
          chosenRun.segNextDest
        ) {
          const decomp = await decomposeMultiLegKrlSegment({
            baseSegment: chosenRun.seg2,
            observedSteps: chosenRun.seg2ObservedSteps,
            segPlan: nextSegPlan,
            segOrigin: chosenRun.hub.place,
            segDest: chosenRun.segNextDest,
            gateway,
            geoResolution,
            departureProfile,
            departureProfileKey,
            resultSource: params.resultSource,
            routeGroupId: params.routeGroupId,
            segmentCache,
          });
          krlSegments = decomp.segments;
          physicalRequests += decomp.physicalRequests;
          billableElements += decomp.billableElements;
          if (decomp.newlyComputedCacheEntries.length > 0) {
            newlyComputedCacheEntries.push(...decomp.newlyComputedCacheEntries);
          }
        }

        const krlChainLabels = krlSegments
          .map((s) => s.lineNameObserved || s.serviceNameObserved)
          .filter((v): v is string => Boolean(v));
        const destGeoToCampus =
          chosenRun.segNextDest &&
          computeGeodesicMeters(
            chosenRun.segNextDest.lat,
            chosenRun.segNextDest.lng,
            destination.lat,
            destination.lng
          );

        for (const r of evalRuns) {
          evaluatedHubCandidates.push({
            hubId: r.hub.hubId,
            hubName: r.hub.hubName,
            lat: r.hub.place.lat,
            lng: r.hub.place.lng,
            coordinateSource: r.hub.coordinateSource,
            hubVerificationTier: r.hubTier,
            geodesicFromOriginMeters: Math.round(r.hub.geodesicFromOriginMeters),
            feederDistanceMeters: r.seg1.distanceMeters,
            trunkDistanceMeters: r.seg2.distanceMeters,
            totalNetworkDistanceMeters: r.totalMeters,
            destinationStationId:
              r === chosenRun ? resolvedKrlDestCandidates[0]?.station.stationId || null : null,
            destinationStationName: r.segNextDest?.displayName || null,
            lastMileDistanceMeters: r === chosenRun ? destGeoToCampus : null,
            krlLineChain: r === chosenRun && krlChainLabels.length > 0 ? krlChainLabels : undefined,
            serviceVerified: r.seg2.serviceVerificationStatus !== 'SERVICE_UNVERIFIED',
            serviceVerificationTier: r.seg2.serviceVerificationTier || 'NOT_APPLICABLE',
            transferVerified: r.seg1.transferVerificationStatus === 'VERIFIED_TRANSFER',
            selected: r === chosenRun,
            rejectionReason:
              r === chosenRun
                ? r.rejectionReason
                : r.rejectionReason ||
                  (r.compliantAndVerified ? 'Kalah jarak total jaringan lebih panjang dari kandidat terpilih.' : null),
          });
        }

        builtSegments.push(chosenRun.seg1);
        if (params.onSegmentCompleted && params.resultSource !== 'DRY_RUN_MOCK' && chosenRun.seg1.status === 'COMPLETED') {
          await params.onSegmentCompleted([...builtSegments], [...newlyComputedCacheEntries]);
        }
        for (const kSeg of krlSegments) {
          builtSegments.push(kSeg);
          if (params.onSegmentCompleted && params.resultSource !== 'DRY_RUN_MOCK' && kSeg.status === 'COMPLETED') {
            await params.onSegmentCompleted([...builtSegments], [...newlyComputedCacheEntries]);
          }
        }

        if (chosenRun.segNextDest) {
          currentOrigin = chosenRun.segNextDest;
        }
        i += 1; // Consumed both ACCESS_FEEDER (i) and TRANSIT (i+1)
        continue;
      }
    }

    // Standard single-segment step inside multimodal chain
    let segDest: CanonicalPlace | null = destination;
    let transferStatus: RouteSegmentResult['transferVerificationStatus'] = 'NOT_APPLICABLE';
    let transferHubName: string | null = null;
    let transferNote: string | null = null;
    let hubVerificationTier: HubVerificationTier = 'NOT_APPLICABLE';
    let hubCoordinateSource: string | null = null;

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
        hubLat: anchor?.place.lat,
        hubLng: anchor?.place.lng,
        hubCoordinateSource: anchor?.coordinateSource,
        fromIsTransit: segPlan.isTransit,
        toIsTransit: nextSegPlan.isTransit,
      });

      transferStatus = transferCheck.status;
      transferHubName = transferCheck.hubName;
      transferNote = transferCheck.reason;
      hubVerificationTier = transferCheck.hubVerificationTier;
      hubCoordinateSource = transferCheck.hubCoordinateSource;

      if (anchor && transferStatus === 'VERIFIED_TRANSFER') {
        segDest = anchor.place;
      } else {
        segDest = null;
      }
    } else if (segPlan.canonicalModeId === 'KRL_COMMUTER') {
      const nowIso = new Date().toISOString();
      const expIso = computeCacheExpiryIso(nowIso);
      const destCandidates = findDestinationKrlStationCandidates({destination, maxCandidates: 3});
      if (destCandidates[0]) {
        segDest = buildPlaceFromKrlStation(destCandidates[0].station, nowIso, expIso, 'hub_dest_');
        destinationStationSelectionReason = `${destCandidates[0].station.name} dipilih sebagai stasiun tujuan KRL optimal menuju ${destination.displayName} (jarak ~${destCandidates[0].geodesicToDestinationMeters} m).`;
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
        vehicleTypeObserved: null,
        departureStopObserved: null,
        arrivalStopObserved: null,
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
        serviceVerificationTier: segPlan.requiresServiceVerification ? 'SERVICE_UNVERIFIED' : 'NOT_APPLICABLE',
        verificationMethod: 'SERVICE_UNVERIFIED',
        modeEvidence: 'REPORTED',
        isInferredAccess: false,
        transferVerificationStatus: 'TRANSFER_BELUM_TERVERIFIKASI',
        hubVerificationTier: 'TRANSFER_UNVERIFIED',
        hubCoordinateSource: null,
        transferHubName: null,
        transferNote:
          transferNote ||
          `Simpul transfer antara ${segPlan.canonicalLabel} dan ${nextSegPlan?.canonicalLabel || 'segmen berikutnya'} belum terverifikasi. Rantai dihentikan agar tidak berputar ke tujuan akhir.`,
        status: 'INCOMPLETE',
        errorMessage:
          transferNote ||
          'Simpul transfer antar-segmen belum terverifikasi (TRANSFER_BELUM_TERVERIFIKASI); jarak tidak dihitung.',
      });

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
          serviceVerificationTier: remPlan.requiresServiceVerification ? 'SERVICE_UNVERIFIED' : 'NOT_APPLICABLE',
          verificationMethod: 'SERVICE_UNVERIFIED',
          modeEvidence: 'REPORTED',
          isInferredAccess: false,
          transferVerificationStatus: 'TRANSFER_BELUM_TERVERIFIKASI',
          hubVerificationTier: 'TRANSFER_UNVERIFIED',
          transferHubName: null,
          transferNote: 'Ditahan karena simpul transfer segmen sebelumnya belum terverifikasi.',
          status: 'INCOMPLETE',
          errorMessage: 'Segmen lanjutan tidak dihitung karena simpul transfer sebelumnya belum terverifikasi.',
        });
      }
      break;
    }

    const segRes = await computeOrLoadSingleSegment({
      gateway,
      segPlan,
      segOrigin: currentOrigin,
      segDest,
      geoResolution,
      departureProfile,
      departureProfileKey,
      resultSource: params.resultSource,
      routeGroupId: params.routeGroupId,
      segmentCache,
      transferStatus,
      transferHubName,
      transferNote,
      hubVerificationTier,
      hubCoordinateSource,
      forceIncompleteIdx,
      expandKrlNetworkGraph: !nextSegPlan && segPlan.canonicalModeId === 'KRL_COMMUTER',
    });
    physicalRequests += segRes.physicalRequests;
    billableElements += segRes.billableElements;
    if (segRes.cacheEntry) {
      newlyComputedCacheEntries.push(segRes.cacheEntry);
    }

    if (
      segPlan.canonicalModeId === 'KRL_COMMUTER' &&
      segRes.segment.status === 'COMPLETED' &&
      !nextSegPlan
    ) {
      const decomp = await decomposeMultiLegKrlSegment({
        baseSegment: segRes.segment,
        observedSteps: segRes.observedSteps,
        segPlan,
        segOrigin: currentOrigin,
        segDest,
        gateway,
        geoResolution,
        departureProfile,
        departureProfileKey,
        resultSource: params.resultSource,
        routeGroupId: params.routeGroupId,
        segmentCache,
      });
      physicalRequests += decomp.physicalRequests;
      billableElements += decomp.billableElements;
      if (decomp.newlyComputedCacheEntries.length > 0) {
        newlyComputedCacheEntries.push(...decomp.newlyComputedCacheEntries);
      }
      for (const s of decomp.segments) {
        builtSegments.push(s);
        if (params.onSegmentCompleted && params.resultSource !== 'DRY_RUN_MOCK' && s.status === 'COMPLETED') {
          await params.onSegmentCompleted([...builtSegments], [...newlyComputedCacheEntries]);
        }
      }
    } else {
      builtSegments.push(segRes.segment);
      if (
        params.onSegmentCompleted &&
        params.resultSource !== 'DRY_RUN_MOCK' &&
        segRes.segment.status === 'COMPLETED'
      ) {
        await params.onSegmentCompleted([...builtSegments], [...newlyComputedCacheEntries]);
      }
    }

    currentOrigin = segDest;
  }

  // Automatic Last-Mile Access Reconstruction (BAGIAN 4)
  // Triggered ONLY when final reported mode is public transit (omitting egress) and current endpoint > 250m from final destination
  const lastPlannedSeg = modePlan.segments[modePlan.segments.length - 1];
  const priorSegmentsValid =
    builtSegments.length > 0 &&
    builtSegments.every(
      (s) =>
        s.status === 'COMPLETED' &&
        s.distanceMeters !== null &&
        s.distanceMeters > 0 &&
        s.serviceVerificationStatus !== 'SERVICE_UNVERIFIED' &&
        s.transferVerificationStatus !== 'TRANSFER_BELUM_TERVERIFIKASI'
    );
  const remainingToFinalDest = computeGeodesicMeters(
    currentOrigin.lat,
    currentOrigin.lng,
    destination.lat,
    destination.lng
  );

  if (lastPlannedSeg?.isTransit && priorSegmentsValid && remainingToFinalDest > 250) {
    const lastMile = await reconstructLastMileAccess({
      gateway,
      originHub: currentOrigin,
      destination,
      segmentIndex: builtSegments.length + 1,
      geoResolution,
      departureProfile,
      departureProfileKey,
      resultSource: params.resultSource,
      routeGroupId: params.routeGroupId,
      segmentCache,
    });
    physicalRequests += lastMile.physicalRequests;
    billableElements += lastMile.billableElements;
    if (lastMile.cacheEntry) {
      newlyComputedCacheEntries.push(lastMile.cacheEntry);
    }

    if (lastMile.segment) {
      const prevIdx = builtSegments.length - 1;
      const arrLower = (builtSegments[prevIdx].arrivalStopObserved || '').toLowerCase();
      const hubShortLast = currentOrigin.displayName
        .toLowerCase()
        .replace(/^stasiun\s+(?:krl|mrt|lrt(?:\s+jabodebek|\s+jakarta)?)\s+/, '')
        .trim();
      const providerConfirmedArr = Boolean(
        arrLower && hubShortLast && (arrLower.includes(hubShortLast) || hubShortLast.includes(arrLower))
      );
      builtSegments[prevIdx] = {
        ...builtSegments[prevIdx],
        transferVerificationStatus: 'VERIFIED_TRANSFER',
        hubVerificationTier:
          builtSegments[prevIdx].hubVerificationTier === 'VERIFIED_PROVIDER_ROUTE' || providerConfirmedArr
            ? 'VERIFIED_PROVIDER_ROUTE'
            : 'VERIFIED_REGISTRY_HUB',
        hubCoordinateSource: 'JABODETABEK_KRL_TOPOLOGY_GRAPH',
        transferHubName: currentOrigin.displayName,
        transferNote: `Transfer otomatis ke segmen last-mile (${lastMile.segment.rawModeText}) di ${currentOrigin.displayName}.`,
      };
      builtSegments.push(lastMile.segment);
      if (
        params.onSegmentCompleted &&
        params.resultSource !== 'DRY_RUN_MOCK' &&
        lastMile.segment.status === 'COMPLETED'
      ) {
        await params.onSegmentCompleted([...builtSegments], [...newlyComputedCacheEntries]);
      }
    }
  }

  // Re-index segments cleanly 1..N so UI, validators, and exporters see contiguous indices
  for (let idx = 0; idx < builtSegments.length; idx++) {
    builtSegments[idx] = {
      ...builtSegments[idx],
      segmentIndex: idx + 1,
    };
  }

  const allComplete =
    builtSegments.length >= modePlan.segments.length &&
    builtSegments.every(
      (s) =>
        s.status === 'COMPLETED' &&
        s.distanceMeters !== null &&
        s.distanceMeters > 0 &&
        s.serviceVerificationStatus !== 'SERVICE_UNVERIFIED' &&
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
    candidateId: `cand_multimodal_${builtSegments.length}seg`,
    providerTravelMode: mainSegmentPlan?.providerTravelMode || 'TRANSIT',
    totalDistanceMeters,
    transitDistanceMeters,
    walkingDistanceMeters,
    durationSeconds,
    transferCount: Math.max(0, builtSegments.length - 1),
    observedSteps: [],
    segments: builtSegments,
    evaluatedHubCandidates,
  };

  return {
    candidate,
    segments: builtSegments,
    evaluatedHubCandidates,
    newlyComputedCacheEntries,
    destinationStationSelectionReason,
    physicalRequests,
    billableElements,
  };
}

