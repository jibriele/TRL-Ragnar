import 'dotenv/config';
import express, {type Request, type Response} from 'express';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {
  BackendSlotManager,
  SecretManagerUnavailableError,
  classifyGoogleMapsHttpError,
  createUpstreamTimeoutSignal,
  scrubServerSecretText,
} from './src/server/slotManager.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);

const ALLOWED_TRAVEL_MODES = new Set(['DRIVE', 'TWO_WHEELER', 'TRANSIT', 'WALK', 'BICYCLE']);
const ALLOWED_MATRIX_MODES = new Set(['DRIVE', 'TWO_WHEELER', 'WALK']);

function isValidLatLng(lat: unknown, lng: unknown): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat >= -90 &&
    lat <= 90 &&
    lng >= -180 &&
    lng <= 180
  );
}

function buildApiWaypoint(input: {placeId?: string; lat?: number; lng?: number}): Record<string, unknown> | null {
  if (input.placeId && typeof input.placeId === 'string' && /^ChIJ[A-Za-z0-9_-]{8,}$/.test(input.placeId)) {
    return {placeId: input.placeId};
  }
  if (isValidLatLng(input.lat, input.lng)) {
    return {
      location: {
        latLng: {
          latitude: input.lat,
          longitude: input.lng,
        },
      },
    };
  }
  return null;
}

export async function createApp(
  slotManager = new BackendSlotManager(),
  options: {skipVite?: boolean} = {}
): Promise<express.Express> {
  // Hydrate persisted API keys & slot metadata from Google Secret Manager on server startup/restart
  await slotManager.initialize();

  const app = express();
  app.use(express.json({limit: '1mb'}));

  // Health & active slot readiness check (0 external Google Maps calls)
  app.get('/api/health', (_req: Request, res: Response) => {
    const summary = slotManager.getSummary();
    const activeSlot = summary.slots.find((s) => s.slotId === summary.activeSlotId) || summary.slots[0];
    const hasKey = Boolean(activeSlot?.isConfigured);
    const liveVerified = Boolean(
      activeSlot?.isConfigured &&
        activeSlot.placesProbe.state === 'OK' &&
        activeSlot.routesProbe.state === 'OK'
    );

    res.json({
      ok: true,
      proxyConfigured: hasKey,
      liveVerified,
      activeSlotId: activeSlot.slotId,
      activeSlotAlias: activeSlot.alias,
      projectLabel: activeSlot.projectLabel || activeSlot.alias,
      maskedKeyHint: activeSlot.maskedKeyHint,
      slotStatus: activeSlot.status,
      placesApiState: activeSlot.placesProbe.state,
      routesApiState: activeSlot.routesProbe.state,
      filledSlots: summary.filledCount,
      standbySlots: summary.standbyCount,
      totals: summary.totals,
      message: hasKey
        ? liveVerified
          ? `Slot aktif "${activeSlot.alias}" (${activeSlot.maskedKeyHint}) terverifikasi siap (Places API & Routes API OK).`
          : `Secret terdeteksi pada "${activeSlot.alias}" (${activeSlot.maskedKeyHint}). Jalankan "Uji Koneksi" di Pengaturan untuk memverifikasi Places API & Routes API sebelum mode LIVE.`
        : 'Belum ada Google Maps API key pada secret server (GOOGLE_MAPS_API_KEY / GOOGLE_MAPS_API_KEY_SLOT_01..10). Tombol LIVE dinonaktifkan secara aman; gunakan Mode Simulasi Dry-Run (0 API Call) atau atur secret backend.',
    });
  });

  // 10-Slot API Key Manager — Non-secret public summary (NEVER exposes raw keys)
  app.get('/api/slots', (_req: Request, res: Response) => {
    res.json(slotManager.getSummary());
  });

  // Check & refresh Google Secret Manager readiness status
  app.get('/api/slots/secret-manager-status', async (_req: Request, res: Response) => {
    try {
      const secretManager = await slotManager.refreshSecretManagerStatus();
      res.json({secretManager, summary: slotManager.getSummary()});
    } catch (err) {
      res.status(500).json({
        error: {
          code: 'SECRET_MANAGER_ERROR',
          message: scrubServerSecretText(
            err instanceof Error ? err.message : 'Gagal memeriksa status Google Secret Manager.'
          ),
        },
      });
    }
  });

  // Add/reveal next available slot (strictly max 10)
  app.post('/api/slots/add', async (_req: Request, res: Response) => {
    try {
      const addedSlotId = await slotManager.addNextVisibleSlot();
      res.json({slotId: addedSlotId, summary: slotManager.getSummary()});
    } catch (err) {
      res.status(400).json({
        error: {
          code: 'MAX_SLOTS_REACHED',
          message: scrubServerSecretText(
            err instanceof Error ? err.message : 'Maksimal 10 slot telah tercapai.'
          ),
        },
      });
    }
  });

  // Update safe failover policy (NEVER allows rotation for quota/billing errors)
  app.put('/api/slots/failover-policy', async (req: Request, res: Response) => {
    const enabled = Boolean(req.body?.safeFailoverEnabled);
    await slotManager.setSafeFailoverEnabled(enabled);
    res.json({summary: slotManager.getSummary()});
  });

  // Save API Key directly into Google Secret Manager (STRICT: rejects with 503 if unconfigured; NEVER returns raw key!)
  app.post('/api/slots/:slotId/key', async (req: Request, res: Response) => {
    const {slotId} = req.params;
    if (!slotManager.isValidSlotId(slotId)) {
      res.status(400).json({
        error: {code: 'INVALID_REQUEST', message: 'Slot ID tidak valid (harus SLOT_01 s.d. SLOT_10).'},
      });
      return;
    }

    const rawApiKey = typeof req.body?.apiKey === 'string' ? req.body.apiKey : '';
    try {
      const saved = await slotManager.saveSlotApiKey(slotId, {
        apiKey: rawApiKey,
        alias: typeof req.body?.alias === 'string' ? req.body.alias : undefined,
        projectLabel: typeof req.body?.projectLabel === 'string' ? req.body.projectLabel : undefined,
        priority: typeof req.body?.priority === 'number' ? req.body.priority : undefined,
      });
      res.json({
        ok: true,
        slot: saved,
        summary: slotManager.getSummary(),
        message: `API Key untuk ${slotId} (${saved.alias}) berhasil disimpan aman ke Google Secret Manager (${saved.maskedKeyHint}).`,
      });
    } catch (err) {
      if (err instanceof SecretManagerUnavailableError) {
        res.status(503).json({
          error: {
            code: 'SECRET_MANAGER_NOT_CONFIGURED',
            message: err.message,
            secretManager: err.health,
          },
          summary: slotManager.getSummary(),
        });
        return;
      }
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: scrubServerSecretText(
            err instanceof Error ? err.message : 'Gagal menyimpan API Key ke Google Secret Manager.'
          ),
        },
      });
    }
  });

  // Update slot non-secret metadata (alias, projectLabel, priority)
  app.put('/api/slots/:slotId', async (req: Request, res: Response) => {
    const {slotId} = req.params;
    if (!slotManager.isValidSlotId(slotId)) {
      res.status(400).json({
        error: {code: 'INVALID_REQUEST', message: 'Slot ID tidak valid (harus SLOT_01 s.d. SLOT_10).'},
      });
      return;
    }

    try {
      const updated = slotManager.updateSlotMetadata(slotId, {
        alias: typeof req.body?.alias === 'string' ? req.body.alias : undefined,
        projectLabel: typeof req.body?.projectLabel === 'string' ? req.body.projectLabel : undefined,
        priority: typeof req.body?.priority === 'number' ? req.body.priority : undefined,
      });
      await slotManager.persistRegistryMetadataIfReady();
      res.json({slot: updated, summary: slotManager.getSummary()});
    } catch (err) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: scrubServerSecretText(err instanceof Error ? err.message : 'Gagal memperbarui slot.'),
        },
      });
    }
  });

  // Activate a slot as primary connection (preserves all client caches & checkpoints)
  app.post('/api/slots/:slotId/activate', async (req: Request, res: Response) => {
    const {slotId} = req.params;
    if (!slotManager.isValidSlotId(slotId)) {
      res.status(400).json({
        error: {code: 'INVALID_REQUEST', message: 'Slot ID tidak valid.'},
      });
      return;
    }
    const result = slotManager.activateSlot(slotId, {
      reason: typeof req.body?.reason === 'string' ? req.body.reason : undefined,
      resumedJobCount: typeof req.body?.resumedJobCount === 'number' ? req.body.resumedJobCount : 0,
      preservedCompletedCount:
        typeof req.body?.preservedCompletedCount === 'number' ? req.body.preservedCompletedCount : 0,
    });
    await slotManager.persistRegistryMetadataIfReady();
    res.json({
      activeSlot: result.activeSlot,
      auditRecord: result.auditRecord,
      summary: slotManager.getSummary(),
    });
  });

  // Minimal live connection test for a single slot (Places API New & Routes API v2 separately)
  app.post('/api/slots/:slotId/test', async (req: Request, res: Response) => {
    const {slotId} = req.params;
    if (!slotManager.isValidSlotId(slotId)) {
      res.status(400).json({
        error: {code: 'INVALID_REQUEST', message: 'Slot ID tidak valid.'},
      });
      return;
    }
    try {
      const tested = await slotManager.testSlotConnection(slotId);
      res.json({slot: tested, summary: slotManager.getSummary()});
    } catch (err) {
      res.status(500).json({
        error: {
          code: 'UNKNOWN_PROVIDER_ERROR',
          message: scrubServerSecretText(err instanceof Error ? err.message : 'Gagal menguji koneksi slot.'),
        },
      });
    }
  });

  // Delete stored API key from Google Secret Manager & reset slot metadata (never touches route results)
  app.delete('/api/slots/:slotId', async (req: Request, res: Response) => {
    const {slotId} = req.params;
    if (!slotManager.isValidSlotId(slotId)) {
      res.status(400).json({
        error: {code: 'INVALID_REQUEST', message: 'Slot ID tidak valid.'},
      });
      return;
    }
    try {
      const reset = await slotManager.deleteSlotAndSecret(slotId);
      res.json({slot: reset, summary: slotManager.getSummary()});
    } catch (err) {
      if (err instanceof SecretManagerUnavailableError) {
        res.status(503).json({
          error: {
            code: 'SECRET_MANAGER_NOT_CONFIGURED',
            message: err.message,
            secretManager: err.health,
          },
          summary: slotManager.getSummary(),
        });
        return;
      }
      res.status(500).json({
        error: {
          code: 'DELETE_SLOT_FAILED',
          message: scrubServerSecretText(
            err instanceof Error ? err.message : 'Gagal menghapus secret dari Google Secret Manager.'
          ),
        },
      });
    }
  });

  // Physical backend request ledger (for honest LOG_API Excel export — zero secrets)
  app.get('/api/logs', (_req: Request, res: Response) => {
    const summary = slotManager.getSummary();
    res.json({
      totals: summary.totals,
      logs: slotManager.getPhysicalLogs(),
      switchAuditLog: summary.switchAuditLog,
    });
  });

  // Google Places API (New): Text Search with minimal FieldMask
  app.post('/api/maps/places-search', async (req: Request, res: Response) => {
    const {slotId, slot, apiKey} = slotManager.getActiveSlotRawKey();
    const routeGroupId = typeof req.body?.routeGroupId === 'string' ? req.body.routeGroupId.slice(0, 40) : null;

    if (!apiKey) {
      res.status(401).json({
        error: {
          code: 'KEY_INVALID',
          message: `Secret server ${slot.envVarName}${slot.fallbackEnvVarName ? ` / ${slot.fallbackEnvVarName}` : ''} belum terkonfigurasi untuk slot aktif "${slot.alias}".`,
        },
      });
      return;
    }

    const textQuery = typeof req.body?.textQuery === 'string' ? req.body.textQuery.trim() : '';
    if (!textQuery || textQuery.length > 260) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'Parameter textQuery wajib diisi (maksimal 260 karakter).',
        },
      });
      return;
    }

    const startedAt = Date.now();
    const fetchImpl = slotManager.getFetchImpl();
    try {
      const upstream = await fetchImpl('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location',
        },
        body: JSON.stringify({
          textQuery,
          languageCode: 'id',
          regionCode: 'ID',
          maxResultCount: 1,
        }),
        signal: createUpstreamTimeoutSignal(slotManager.getUpstreamTimeoutMs()),
      });
      const durationMs = Date.now() - startedAt;

      const data = (await upstream.json().catch(() => ({}))) as {
        error?: {status?: string; message?: string};
        places?: Array<{
          id?: string;
          displayName?: {text?: string};
          formattedAddress?: string;
          location?: {latitude?: number; longitude?: number};
        }>;
      };

      if (!upstream.ok) {
        const cls = classifyGoogleMapsHttpError({
          httpStatus: upstream.status,
          statusCode: data.error?.status,
          message: data.error?.message,
          service: 'PLACES_API_NEW',
        });
        if (cls.pauseQueueImmediately || cls.allowFailoverRotation) {
          slotManager.recordSlotError(slotId, cls.category, data.error?.message || cls.userGuidance);
        }
        slotManager.recordLiveServiceOutcome({
          slotId,
          service: 'PLACES_API_NEW',
          ok: false,
          latencyMs: durationMs,
          errorCategory: cls.category,
          message: data.error?.message || cls.userGuidance,
        });
        const failover = cls.allowFailoverRotation
          ? await slotManager.trySafeFailoverOnError(slotId, cls.category)
          : {switched: false, newSlotId: null, reason: ''};
        const logRec = slotManager.recordPhysicalLog({
          routeGroupId,
          segmentId: null,
          slotId,
          slotAlias: slot.alias,
          projectLabel: slot.projectLabel,
          service: 'PLACES_API_NEW',
          operation: 'places:searchText',
          cacheOutcome: 'MISS',
          retryCount: 0,
          durationMs,
          httpStatus: upstream.status,
          providerErrorCode: cls.category,
          actuallySentToGoogle: true,
          physicalRequestCount: 1,
          note: failover.switched
            ? `${cls.userGuidance} Failover aman dialihkan ke ${failover.newSlotId}.`
            : cls.userGuidance,
        });
        res.status(upstream.status).json({
          error: {
            code: cls.category,
            service: 'PLACES_API_NEW',
            activeSlotId: slotId,
            retryable: cls.retryable,
            pauseQueueImmediately: cls.pauseQueueImmediately,
            message: scrubServerSecretText(data.error?.message || cls.userGuidance),
            guidance: cls.userGuidance,
            correlationId: logRec.correlationId,
            failoverSwitchedToSlotId: failover.switched ? failover.newSlotId : null,
          },
        });
        return;
      }

      slotManager.recordLiveServiceOutcome({
        slotId,
        service: 'PLACES_API_NEW',
        ok: true,
        latencyMs: durationMs,
      });

      const logRec = slotManager.recordPhysicalLog({
        routeGroupId,
        segmentId: null,
        slotId,
        slotAlias: slot.alias,
        projectLabel: slot.projectLabel,
        service: 'PLACES_API_NEW',
        operation: 'places:searchText',
        cacheOutcome: 'MISS',
        retryCount: 0,
        durationMs,
        httpStatus: upstream.status,
        providerErrorCode: null,
        actuallySentToGoogle: true,
        physicalRequestCount: 1,
        note: `Places search sukses (${data.places?.length || 0} kandidat).`,
      });

      const top = data.places?.[0];
      if (!top || !top.location || typeof top.location.latitude !== 'number' || typeof top.location.longitude !== 'number') {
        res.json({place: null, correlationId: logRec.correlationId, slotId, slotAlias: slot.alias});
        return;
      }

      res.json({
        correlationId: logRec.correlationId,
        slotId,
        slotAlias: slot.alias,
        place: {
          id: top.id || '',
          displayName: top.displayName?.text || textQuery,
          formattedAddress: top.formattedAddress || textQuery,
          lat: top.location.latitude,
          lng: top.location.longitude,
        },
      });
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const errMsg = err instanceof Error ? `${err.name}: ${err.message}` : 'Upstream Places API failed.';
      const cls = classifyGoogleMapsHttpError({
        message: errMsg,
        service: 'PLACES_API_NEW',
      });
      const resolvedCat =
        cls.category === 'UNKNOWN_PROVIDER_ERROR' ? 'NETWORK_TEMPORARY_ERROR' : cls.category;
      const httpCode = resolvedCat === 'NETWORK_TIMEOUT' ? 504 : 502;
      slotManager.recordLiveServiceOutcome({
        slotId,
        service: 'PLACES_API_NEW',
        ok: false,
        latencyMs: durationMs,
        errorCategory: resolvedCat,
        message: errMsg,
      });
      slotManager.recordPhysicalLog({
        routeGroupId,
        segmentId: null,
        slotId,
        slotAlias: slot.alias,
        projectLabel: slot.projectLabel,
        service: 'PLACES_API_NEW',
        operation: 'places:searchText',
        cacheOutcome: 'MISS',
        retryCount: 0,
        durationMs,
        httpStatus: httpCode,
        providerErrorCode: resolvedCat,
        actuallySentToGoogle: true,
        physicalRequestCount: 1,
        note:
          resolvedCat === 'NETWORK_TIMEOUT'
            ? 'Network timeout saat menghubungi Places API (New).'
            : 'Gangguan jaringan sementara saat menghubungi Places API (New).',
      });
      res.status(httpCode).json({
        error: {
          code: resolvedCat,
          service: 'PLACES_API_NEW',
          activeSlotId: slotId,
          retryable: true,
          pauseQueueImmediately: false,
          message: scrubServerSecretText(err instanceof Error ? err.message : 'Upstream Places API failed.'),
        },
      });
    }
  });

  // Google Routes API v2: computeRoutes with computeAlternativeRoutes & minimal FieldMask
  app.post('/api/maps/compute-routes', async (req: Request, res: Response) => {
    const {slotId, slot, apiKey} = slotManager.getActiveSlotRawKey();
    const routeGroupId = typeof req.body?.routeGroupId === 'string' ? req.body.routeGroupId.slice(0, 40) : null;
    const segmentId = typeof req.body?.segmentId === 'string' ? req.body.segmentId.slice(0, 40) : null;

    if (!apiKey) {
      res.status(401).json({
        error: {
          code: 'KEY_INVALID',
          message: `Secret server ${slot.envVarName}${slot.fallbackEnvVarName ? ` / ${slot.fallbackEnvVarName}` : ''} belum terkonfigurasi untuk slot aktif "${slot.alias}".`,
        },
      });
      return;
    }

    const originWp = buildApiWaypoint(req.body?.origin || {});
    const destWp = buildApiWaypoint(req.body?.destination || {});
    const travelMode = typeof req.body?.travelMode === 'string' ? req.body.travelMode : '';

    if (!originWp || !destWp || !ALLOWED_TRAVEL_MODES.has(travelMode)) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'Origin, destination, atau travelMode tidak valid.',
        },
      });
      return;
    }

    const body: Record<string, unknown> = {
      origin: originWp,
      destination: destWp,
      travelMode,
      computeAlternativeRoutes: true,
      languageCode: 'id',
      units: 'METRIC',
    };

    if (travelMode === 'DRIVE' || travelMode === 'TWO_WHEELER') {
      body.requestedReferenceRoutes = ['SHORTER_DISTANCE'];
    }

    if (travelMode === 'TRANSIT' && typeof req.body?.departureTimeIso === 'string') {
      const parsedMs = Date.parse(req.body.departureTimeIso);
      if (Number.isFinite(parsedMs) && parsedMs > Date.now()) {
        body.departureTime = new Date(parsedMs).toISOString();
      }
    }

    const fieldMask = [
      'routes.distanceMeters',
      'routes.duration',
      'routes.legs.distanceMeters',
      'routes.legs.duration',
      'routes.legs.steps.distanceMeters',
      'routes.legs.steps.staticDuration',
      'routes.legs.steps.travelMode',
      'routes.legs.steps.transitDetails.stopDetails',
      'routes.legs.steps.transitDetails.transitLine',
    ].join(',');

    const startedAt = Date.now();
    const fetchImpl = slotManager.getFetchImpl();
    try {
      const upstream = await fetchImpl('https://routes.googleapis.com/directions/v2:computeRoutes', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Goog-Api-Key': apiKey,
          'X-Goog-FieldMask': fieldMask,
        },
        body: JSON.stringify(body),
        signal: createUpstreamTimeoutSignal(slotManager.getUpstreamTimeoutMs()),
      });
      const durationMs = Date.now() - startedAt;

      const data = (await upstream.json().catch(() => ({}))) as {
        error?: {status?: string; message?: string};
        routes?: unknown[];
      };

      if (!upstream.ok) {
        const cls = classifyGoogleMapsHttpError({
          httpStatus: upstream.status,
          statusCode: data.error?.status,
          message: data.error?.message,
          service: 'ROUTES_API_V2',
        });
        if (cls.pauseQueueImmediately || cls.allowFailoverRotation) {
          slotManager.recordSlotError(slotId, cls.category, data.error?.message || cls.userGuidance);
        }
        slotManager.recordLiveServiceOutcome({
          slotId,
          service: 'ROUTES_API_V2',
          ok: false,
          latencyMs: durationMs,
          errorCategory: cls.category,
          message: data.error?.message || cls.userGuidance,
        });
        const failover = cls.allowFailoverRotation
          ? await slotManager.trySafeFailoverOnError(slotId, cls.category)
          : {switched: false, newSlotId: null, reason: ''};
        const logRec = slotManager.recordPhysicalLog({
          routeGroupId,
          segmentId,
          slotId,
          slotAlias: slot.alias,
          projectLabel: slot.projectLabel,
          service: 'ROUTES_API_V2',
          operation: `computeRoutes:${travelMode}`,
          cacheOutcome: 'MISS',
          retryCount: 0,
          durationMs,
          httpStatus: upstream.status,
          providerErrorCode: cls.category,
          actuallySentToGoogle: true,
          physicalRequestCount: 1,
          note: failover.switched
            ? `${cls.userGuidance} Failover aman dialihkan ke ${failover.newSlotId}.`
            : cls.userGuidance,
        });
        res.status(upstream.status).json({
          error: {
            code: cls.category,
            service: 'ROUTES_API_V2',
            activeSlotId: slotId,
            retryable: cls.retryable,
            pauseQueueImmediately: cls.pauseQueueImmediately,
            message: scrubServerSecretText(data.error?.message || cls.userGuidance),
            guidance: cls.userGuidance,
            correlationId: logRec.correlationId,
            failoverSwitchedToSlotId: failover.switched ? failover.newSlotId : null,
          },
        });
        return;
      }

      slotManager.recordLiveServiceOutcome({
        slotId,
        service: 'ROUTES_API_V2',
        ok: true,
        latencyMs: durationMs,
      });

      const logRec = slotManager.recordPhysicalLog({
        routeGroupId,
        segmentId,
        slotId,
        slotAlias: slot.alias,
        projectLabel: slot.projectLabel,
        service: 'ROUTES_API_V2',
        operation: `computeRoutes:${travelMode}`,
        cacheOutcome: 'MISS',
        retryCount: 0,
        durationMs,
        httpStatus: upstream.status,
        providerErrorCode: null,
        actuallySentToGoogle: true,
        physicalRequestCount: 1,
        note: `Routes API sukses (${data.routes?.length || 0} kandidat).`,
      });

      res.json({
        correlationId: logRec.correlationId,
        slotId,
        slotAlias: slot.alias,
        routes: data.routes || [],
      });
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const errMsg = err instanceof Error ? `${err.name}: ${err.message}` : 'Upstream Routes API failed.';
      const cls = classifyGoogleMapsHttpError({
        message: errMsg,
        service: 'ROUTES_API_V2',
      });
      const resolvedCat =
        cls.category === 'UNKNOWN_PROVIDER_ERROR' ? 'NETWORK_TEMPORARY_ERROR' : cls.category;
      const httpCode = resolvedCat === 'NETWORK_TIMEOUT' ? 504 : 502;
      slotManager.recordLiveServiceOutcome({
        slotId,
        service: 'ROUTES_API_V2',
        ok: false,
        latencyMs: durationMs,
        errorCategory: resolvedCat,
        message: errMsg,
      });
      slotManager.recordPhysicalLog({
        routeGroupId,
        segmentId,
        slotId,
        slotAlias: slot.alias,
        projectLabel: slot.projectLabel,
        service: 'ROUTES_API_V2',
        operation: `computeRoutes:${travelMode}`,
        cacheOutcome: 'MISS',
        retryCount: 0,
        durationMs,
        httpStatus: httpCode,
        providerErrorCode: resolvedCat,
        actuallySentToGoogle: true,
        physicalRequestCount: 1,
        note:
          resolvedCat === 'NETWORK_TIMEOUT'
            ? 'Network timeout saat menghubungi Routes API v2.'
            : 'Gangguan jaringan sementara saat menghubungi Routes API v2.',
      });
      res.status(httpCode).json({
        error: {
          code: resolvedCat,
          service: 'ROUTES_API_V2',
          activeSlotId: slotId,
          retryable: true,
          pauseQueueImmediately: false,
          message: scrubServerSecretText(err instanceof Error ? err.message : 'Upstream Routes API failed.'),
        },
      });
    }
  });

  // Google Routes API v2: computeRouteMatrix (strictly non-transit, max 25 origins x 1 destination)
  app.post('/api/maps/compute-matrix', async (req: Request, res: Response) => {
    const {slotId, slot, apiKey} = slotManager.getActiveSlotRawKey();
    if (!apiKey) {
      res.status(401).json({
        error: {
          code: 'KEY_INVALID',
          message: `Secret server ${slot.envVarName} belum terkonfigurasi untuk slot aktif "${slot.alias}".`,
        },
      });
      return;
    }

    const originsRaw = Array.isArray(req.body?.origins) ? req.body.origins : [];
    const destWp = buildApiWaypoint(req.body?.destination || {});
    const travelMode = typeof req.body?.travelMode === 'string' ? req.body.travelMode : '';

    if (
      originsRaw.length === 0 ||
      originsRaw.length > 25 ||
      !destWp ||
      !ALLOWED_MATRIX_MODES.has(travelMode)
    ) {
      res.status(400).json({
        error: {
          code: 'INVALID_REQUEST',
          message: 'Matrix hanya mendukung 1..25 origins, 1 destination, dan moda DRIVE/TWO_WHEELER/WALK.',
        },
      });
      return;
    }

    const origins = originsRaw
      .map((o: {placeId?: string; lat?: number; lng?: number}) => buildApiWaypoint(o))
      .filter(Boolean)
      .map((waypoint: Record<string, unknown>) => ({waypoint}));

    if (origins.length !== originsRaw.length) {
      res.status(400).json({
        error: {code: 'INVALID_REQUEST', message: 'Sebagian koordinat origin tidak valid.'},
      });
      return;
    }

    const startedAt = Date.now();
    const fetchImpl = slotManager.getFetchImpl();
    try {
      const upstream = await fetchImpl(
        'https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': apiKey,
            'X-Goog-FieldMask': 'originIndex,destinationIndex,status,condition,distanceMeters,duration',
          },
          body: JSON.stringify({
            origins,
            destinations: [{waypoint: destWp}],
            travelMode,
          }),
          signal: createUpstreamTimeoutSignal(slotManager.getUpstreamTimeoutMs()),
        }
      );
      const durationMs = Date.now() - startedAt;

      const data = (await upstream.json().catch(() => ([]))) as unknown;
      if (!upstream.ok) {
        const errObj = Array.isArray(data)
          ? data[0]?.error
          : (data as {error?: {status?: string; message?: string}})?.error;
        const cls = classifyGoogleMapsHttpError({
          httpStatus: upstream.status,
          statusCode: errObj?.status,
          message: errObj?.message,
          service: 'ROUTE_MATRIX_V2',
        });
        if (cls.pauseQueueImmediately || cls.allowFailoverRotation) {
          slotManager.recordSlotError(slotId, cls.category, errObj?.message || cls.userGuidance);
        }
        const failover = cls.allowFailoverRotation
          ? await slotManager.trySafeFailoverOnError(slotId, cls.category)
          : {switched: false, newSlotId: null, reason: ''};
        slotManager.recordPhysicalLog({
          routeGroupId: null,
          segmentId: null,
          slotId,
          slotAlias: slot.alias,
          projectLabel: slot.projectLabel,
          service: 'ROUTE_MATRIX_V2',
          operation: `computeRouteMatrix:${travelMode}(${origins.length})`,
          cacheOutcome: 'MISS',
          retryCount: 0,
          durationMs,
          httpStatus: upstream.status,
          providerErrorCode: cls.category,
          actuallySentToGoogle: true,
          physicalRequestCount: 1,
          note: failover.switched
            ? `${cls.userGuidance} Failover aman dialihkan ke ${failover.newSlotId}.`
            : cls.userGuidance,
        });
        res.status(upstream.status).json({
          error: {
            code: cls.category,
            service: 'ROUTE_MATRIX_V2',
            activeSlotId: slotId,
            retryable: cls.retryable,
            pauseQueueImmediately: cls.pauseQueueImmediately,
            message: scrubServerSecretText(errObj?.message || cls.userGuidance),
            failoverSwitchedToSlotId: failover.switched ? failover.newSlotId : null,
          },
        });
        return;
      }

      slotManager.recordPhysicalLog({
        routeGroupId: null,
        segmentId: null,
        slotId,
        slotAlias: slot.alias,
        projectLabel: slot.projectLabel,
        service: 'ROUTE_MATRIX_V2',
        operation: `computeRouteMatrix:${travelMode}(${origins.length})`,
        cacheOutcome: 'MISS',
        retryCount: 0,
        durationMs,
        httpStatus: upstream.status,
        providerErrorCode: null,
        actuallySentToGoogle: true,
        physicalRequestCount: 1,
        note: `Route Matrix sukses (${origins.length} billable elements).`,
      });

      res.json({elements: Array.isArray(data) ? data : [], slotId});
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      const errMsg = err instanceof Error ? `${err.name}: ${err.message}` : 'Upstream Route Matrix failed.';
      const cls = classifyGoogleMapsHttpError({
        message: errMsg,
        service: 'ROUTE_MATRIX_V2',
      });
      const resolvedCat =
        cls.category === 'UNKNOWN_PROVIDER_ERROR' ? 'NETWORK_TEMPORARY_ERROR' : cls.category;
      const httpCode = resolvedCat === 'NETWORK_TIMEOUT' ? 504 : 502;
      slotManager.recordPhysicalLog({
        routeGroupId: null,
        segmentId: null,
        slotId,
        slotAlias: slot.alias,
        projectLabel: slot.projectLabel,
        service: 'ROUTE_MATRIX_V2',
        operation: `computeRouteMatrix:${travelMode}(${origins.length})`,
        cacheOutcome: 'MISS',
        retryCount: 0,
        durationMs,
        httpStatus: httpCode,
        providerErrorCode: resolvedCat,
        actuallySentToGoogle: true,
        physicalRequestCount: 1,
        note: 'Timeout atau gangguan jaringan saat menghubungi Route Matrix v2.',
      });
      res.status(httpCode).json({
        error: {
          code: resolvedCat,
          service: 'ROUTE_MATRIX_V2',
          activeSlotId: slotId,
          retryable: true,
          pauseQueueImmediately: false,
          message: scrubServerSecretText(err instanceof Error ? err.message : 'Upstream Route Matrix failed.'),
        },
      });
    }
  });

  const isProduction = (process.env.NODE_ENV || 'development') === 'production';
  if (!options.skipVite && !isProduction) {
    const {createServer: createViteServer} = await import('vite');
    const vite = await createViteServer({
      server: {middlewareMode: true},
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else if (!options.skipVite) {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  return app;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  createApp()
    .then((app) => {
      app.listen(PORT, '0.0.0.0', () => {
        console.log(`Trisakti Route Lab server listening on http://localhost:${PORT}`);
      });
    })
    .catch((err) => {
      console.error('Failed to start server:', scrubServerSecretText(String(err)));
      process.exit(1);
    });
}
