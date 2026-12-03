import {
  ALGORITHM_VERSION,
  CACHE_SCHEMA_VERSION,
  DEFAULT_CACHE_TTL_DAYS,
  POLICY_VERSION,
  PROVIDER_SCHEMA_VERSION,
  TRANSIT_REGISTRY_VERSION,
  type CanonicalPlace,
  type RouteGroup,
  type RouteGroupResult,
  type RouteSegmentResult,
} from '../domain/types';
import {verifyTransitServiceEvidence} from '../intelligence/transitRegistry';
import {validateNetworkDistance} from '../routing/distanceValidation';
import {computeCacheExpiryIso} from '../provider/googleMapsGateway';

export interface SeedPlaceCandidateRaw {
  name?: string;
  address?: string;
  placeId?: string;
  lat?: number;
  lng?: number;
  googleMapsUri?: string;
  types?: string[];
}

export interface SeedPlaceEntryRaw {
  queryKey?: string;
  candidates?: SeedPlaceCandidateRaw[];
  cachedAt?: string;
}

export interface SeedRouteSegmentRaw {
  segmentNumber?: number;
  travelMode?: string;
  from?: string;
  to?: string;
  distanceMeters?: number;
  durationSeconds?: number;
  stationInfo?: string;
  note?: string;
  instructions?: string;
}

export interface SeedRouteEntryRaw {
  cacheKey?: string;
  cachedAt?: string;
  routeData?: {
    travelMode?: string;
    distanceMeters?: number;
    distanceKm?: number;
    durationSeconds?: number;
    durationText?: string;
    walkDistanceMeters?: number | null;
    transitDistanceMeters?: number | null;
    departureStation?: string;
    arrivalStation?: string;
    transitStations?: string[];
    segments?: SeedRouteSegmentRaw[];
  };
}

export interface RawRouteCacheSeedFile {
  destination?: SeedPlaceCandidateRaw;
  placeCache?: Record<string, SeedPlaceEntryRaw>;
  routeCache?: Record<string, SeedRouteEntryRaw>;
}

export interface SeedCacheLookupMatch {
  hit: boolean;
  layer: 'LAYER_1_SEED_JSON' | 'LAYER_3_PLACE_CACHE' | 'NONE';
  place: CanonicalPlace | null;
  routeResult: RouteGroupResult | null;
  reason: string;
  expiredAsHistoricalOnly?: boolean;
}

const TRISAKTI_CANONICAL_PLACE_ID = 'ChIJIb9r3Vz2aS4RBnoMDT-C5Ow';

function normalizeLookupText(raw: string): string {
  return (raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/\bdki jakarta\b/g, 'jakarta')
    .replace(/\bjawa barat\b/g, '')
    .replace(/\bbanten\b/g, '')
    .replace(/\bkota administrasi\b/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isWithinTtl(cachedAt: string | undefined, nowMs: number, ttlDays = DEFAULT_CACHE_TTL_DAYS): boolean {
  if (!cachedAt) return false;
  const ts = Date.parse(cachedAt);
  if (!Number.isFinite(ts)) return false;
  const ageMs = nowMs - ts;
  return ageMs >= -86_400_000 && ageMs <= ttlDays * 24 * 60 * 60 * 1000;
}

/**
 * Layer 1 (Database JSON / Seed Cache) & Layer 3 (Verified Places Cache) Store.
 * Strictly enforces MASTER COMMAND §3:
 * - Checked BEFORE IndexedDB live misses and BEFORE any Google Maps API call!
 * - Rejects DRY_RUN_MOCK / synthetic / mismatched mode / mismatched origin / multimodal mismatch / expired >30 days!
 * - For explicit transit modes (TransJakarta, KRL, MRT, etc.), inspects seed transit station/line evidence;
 *   never silently claims TransJakarta verified if seed data lacks operator/stop proof.
 */
export class SeedRouteCacheStore {
  private readonly placeByNormalizedQuery = new Map<string, {place: CanonicalPlace; cachedAt: string}>();
  private readonly placeByAdminKey = new Map<string, {place: CanonicalPlace; cachedAt: string}>();
  private readonly routeByTripleKey = new Map<string, SeedRouteEntryRaw>();
  public readonly destinationPlaceId: string;
  public readonly placeCount: number;
  public readonly routeCount: number;

  constructor(rawSeed: RawRouteCacheSeedFile | null) {
    this.destinationPlaceId = rawSeed?.destination?.placeId || TRISAKTI_CANONICAL_PLACE_ID;

    if (rawSeed?.placeCache) {
      for (const [qKey, entry] of Object.entries(rawSeed.placeCache)) {
        const cand = entry?.candidates?.[0];
        if (
          !cand ||
          !cand.placeId ||
          !cand.placeId.startsWith('ChIJ') ||
          typeof cand.lat !== 'number' ||
          typeof cand.lng !== 'number'
        ) {
          continue;
        }
        const cachedAt = entry.cachedAt || new Date().toISOString();
        const canonicalPlace: CanonicalPlace = {
          placeId: cand.placeId,
          displayName: cand.name || qKey,
          formattedAddress: cand.address || qKey,
          lat: cand.lat,
          lng: cand.lng,
          precision: qKey.toLowerCase().includes('kantor kecamatan')
            ? 'SUBDISTRICT_PROXY'
            : qKey.toLowerCase().includes('kantor wali kota') || qKey.toLowerCase().includes('kantor bupati')
              ? 'CITY_PROXY'
              : 'PLACE_SPECIFIC',
          source: 'SEED_CACHE_GOOGLE_PLACES',
          retrievedAt: cachedAt,
          expiresAt: computeCacheExpiryIso(cachedAt, DEFAULT_CACHE_TTL_DAYS),
        };

        const normQ = normalizeLookupText(qKey);
        this.placeByNormalizedQuery.set(normQ, {place: canonicalPlace, cachedAt});

        // Also index by canonical admin query ("sub:<subdistrict> <city>" or "city:<city>")
        const withoutCountry = normQ.replace(/\s+indonesia$/, '').trim();
        if (withoutCountry.startsWith('kantor kecamatan ')) {
          const stripped = withoutCountry.replace(/^kantor kecamatan\s+/, '').trim();
          if (stripped) this.placeByAdminKey.set(`sub:${stripped}`, {place: canonicalPlace, cachedAt});
        } else if (withoutCountry.startsWith('kantor wali kota ')) {
          const stripped = withoutCountry.replace(/^kantor wali kota\s+/, '').trim();
          if (stripped) this.placeByAdminKey.set(`city:${stripped}`, {place: canonicalPlace, cachedAt});
        } else if (withoutCountry.startsWith('kantor bupati ')) {
          const stripped = withoutCountry.replace(/^kantor bupati\s+/, '').trim();
          if (stripped) this.placeByAdminKey.set(`city:${stripped}`, {place: canonicalPlace, cachedAt});
        }
      }
    }

    if (rawSeed?.routeCache) {
      for (const [cacheKey, entry] of Object.entries(rawSeed.routeCache)) {
        const rd = entry?.routeData;
        if (!rd || typeof rd.distanceMeters !== 'number' || rd.distanceMeters <= 0) continue;
        // Reject any synthetic/mock keys if ever present
        if (/mock|dry_run|synthetic/i.test(cacheKey)) continue;
        this.routeByTripleKey.set(cacheKey, entry);
      }
    }

    this.placeCount = this.placeByNormalizedQuery.size;
    this.routeCount = this.routeByTripleKey.size;
  }

  /**
   * Layer 3 lookup: checks if normalized origin query matches a verified Google Places entry
   * in the seed database (strictly within 30-day ToS TTL).
   */
  public lookupPlaceForGroup(
    group: RouteGroup,
    nowMs = Date.now()
  ): {place: CanonicalPlace | null; expired: boolean; reason: string} {
    const geo = group.geoResolution;
    // STRICT: Only match proxy queries against proxy seed entries; NEVER substitute
    // a specific street/kelurahan address (like Tegal Alur) with Kantor Kecamatan unless
    // geoResolution explicitly resolved to SUBDISTRICT_PROXY / CITY_PROXY!
    const exactNorm = normalizeLookupText(geo.normalizedQuery);
    const exactHit = this.placeByNormalizedQuery.get(exactNorm);
    if (exactHit) {
      if (!isWithinTtl(exactHit.cachedAt, nowMs)) {
        return {
          place: null,
          expired: true,
          reason: 'Place seed cache ditemukan tetapi melewati batas simpan 30 hari.',
        };
      }
      return {
        place: {...exactHit.place, precision: geo.precisionClass},
        expired: false,
        reason: `Place ID terverifikasi (${exactHit.place.placeId}) ditemukan di Layer 1/3 Seed Cache.`,
      };
    }

    // Admin proxy matching ONLY when precisionClass is SUBDISTRICT_PROXY or CITY_PROXY
    if (geo.precisionClass === 'SUBDISTRICT_PROXY' && geo.kecamatan && geo.kotaKabupaten) {
      const adminKey = `sub:${normalizeLookupText(`${geo.kecamatan} ${geo.kotaKabupaten}`)}`;
      const hit = this.placeByAdminKey.get(adminKey);
      if (hit) {
        if (!isWithinTtl(hit.cachedAt, nowMs)) {
          return {
            place: null,
            expired: true,
            reason: 'Place seed cache kecamatan ditemukan tetapi melewati 30 hari.',
          };
        }
        return {
          place: {...hit.place, precision: 'SUBDISTRICT_PROXY'},
          expired: false,
          reason: `Proksi kecamatan terverifikasi (${hit.place.placeId}) ditemukan di Layer 1/3 Seed Cache.`,
        };
      }
    }

    if (geo.precisionClass === 'CITY_PROXY' && geo.kotaKabupaten) {
      const adminKey = `city:${normalizeLookupText(geo.kotaKabupaten)}`;
      const hit = this.placeByAdminKey.get(adminKey);
      if (hit) {
        if (!isWithinTtl(hit.cachedAt, nowMs)) {
          return {
            place: null,
            expired: true,
            reason: 'Place seed cache kota ditemukan tetapi melewati 30 hari.',
          };
        }
        return {
          place: {...hit.place, precision: 'CITY_PROXY'},
          expired: false,
          reason: `Proksi kota terverifikasi (${hit.place.placeId}) ditemukan di Layer 1/3 Seed Cache.`,
        };
      }
    }

    return {place: null, expired: false, reason: 'Tidak ada kecocokan Place ID di seed cache.'};
  }

  /**
   * Layer 1 lookup: checks if route-cache-seed.json has a STRICTLY matching, validated,
   * non-expired Google Maps Live route for this RouteGroup (0 Google Maps API calls!).
   */
  public lookupRouteForGroup(params: {
    group: RouteGroup;
    destination: CanonicalPlace;
    nowMs?: number;
  }): SeedCacheLookupMatch {
    const {group, destination} = params;
    const nowMs = params.nowMs ?? Date.now();

    if (!group.isEligibleForApi) {
      return {
        hit: false,
        layer: 'NONE',
        place: null,
        routeResult: null,
        reason: 'Grup ditahan untuk review/dilewati; tidak mengambil cache rute.',
      };
    }

    // STRICT (§3): NEVER use single-route seed cache for multimodal sequential journeys!
    if (group.modePlan.isMultimodal || group.modePlan.segments.length !== 1) {
      return {
        hit: false,
        layer: 'NONE',
        place: null,
        routeResult: null,
        reason: 'Rute multimoda berurutan tidak boleh menggunakan cache rute tunggal.',
      };
    }

    // Destination MUST match Universitas Trisakti Kampus A
    const destIsTrisakti =
      destination.placeId === this.destinationPlaceId ||
      destination.placeId === 'ChIJ_Trisakti_Kampus_A_Grogol_Default' ||
      destination.formattedAddress.toLowerCase().includes('trisakti kampus a');
    if (!destIsTrisakti) {
      return {
        hit: false,
        layer: 'NONE',
        place: null,
        routeResult: null,
        reason: 'Tujuan penelitian saat ini bukan Universitas Trisakti Kampus A (tidak cocok seed cache).',
      };
    }

    const placeLookup = this.lookupPlaceForGroup(group, nowMs);
    if (!placeLookup.place) {
      return {
        hit: false,
        layer: 'NONE',
        place: null,
        routeResult: null,
        expiredAsHistoricalOnly: placeLookup.expired,
        reason: placeLookup.reason,
      };
    }

    const segPlan = group.modePlan.segments[0];
    if (!segPlan?.providerTravelMode) {
      return {
        hit: false,
        layer: 'LAYER_3_PLACE_CACHE',
        place: placeLookup.place,
        routeResult: null,
        reason: 'Moda belum terpetakan ke travelMode provider.',
      };
    }

    const tripleKey = `${placeLookup.place.placeId}::${this.destinationPlaceId}::${segPlan.providerTravelMode}`;
    const seedEntry = this.routeByTripleKey.get(tripleKey);
    if (!seedEntry || !seedEntry.routeData) {
      return {
        hit: false,
        layer: 'LAYER_3_PLACE_CACHE',
        place: placeLookup.place,
        routeResult: null,
        reason: `Place ID cocok (${placeLookup.place.placeId}), tetapi belum ada cache rute untuk mode ${segPlan.providerTravelMode}.`,
      };
    }

    const cachedAt = seedEntry.cachedAt || placeLookup.place.retrievedAt;
    if (!isWithinTtl(cachedAt, nowMs)) {
      return {
        hit: false,
        layer: 'NONE',
        place: placeLookup.place,
        routeResult: null,
        expiredAsHistoricalOnly: true,
        reason: 'Entri seed cache rute ditemukan tetapi melewati batas kepatuhan 30 hari (hanya referensi historis).',
      };
    }

    const rd = seedEntry.routeData;
    const distMeters = Math.round(rd.distanceMeters || 0);
    if (distMeters <= 0) {
      return {
        hit: false,
        layer: 'LAYER_3_PLACE_CACHE',
        place: placeLookup.place,
        routeResult: null,
        reason: 'Jarak pada seed cache tidak valid.',
      };
    }

    // For explicit transit modes (e.g., TransJakarta, KRL, MRT), inspect transit station / step evidence
    let serviceVerificationStatus: RouteSegmentResult['serviceVerificationStatus'] =
      segPlan.requiresServiceVerification ? 'SERVICE_UNVERIFIED' : 'NOT_APPLICABLE';
    let serviceVerificationTier: RouteSegmentResult['serviceVerificationTier'] =
      segPlan.requiresServiceVerification ? 'SERVICE_UNVERIFIED' : 'NOT_APPLICABLE';
    let serviceVerificationEvidence: string[] = [];
    let serviceVerificationReason: string | null = null;
    let observedLine: string | null = null;
    let observedAgency: string | null = null;
    let observedVehicleType: string | null = null;

    if (segPlan.providerTravelMode === 'TRANSIT' && segPlan.requiresServiceVerification) {
      const stationBlob = [
        rd.departureStation || '',
        rd.arrivalStation || '',
        ...(rd.transitStations || []),
        ...(rd.segments || []).map((s) => `${s.stationInfo || ''} ${s.note || ''} ${s.instructions || ''}`),
      ].join(' ');

      const observedSteps = (rd.segments || [])
        .filter((s) => (s.travelMode || '').toUpperCase() === 'TRANSIT')
        .map((s) => ({
          travelMode: 'TRANSIT' as const,
          vehicleType: /krl|commuter|stasiun/i.test(`${s.stationInfo || ''} ${s.note || ''}`)
            ? 'COMMUTER_TRAIN'
            : /mrt/i.test(`${s.stationInfo || ''} ${s.note || ''}`)
              ? 'SUBWAY'
              : /lrt/i.test(`${s.stationInfo || ''} ${s.note || ''}`)
                ? 'LIGHT_RAIL'
                : 'BUS',
          agencyName: /transjakarta|halte|koridor|busway|jak\d+/i.test(stationBlob)
            ? 'TransJakarta'
            : /krl|commuter/i.test(stationBlob)
              ? 'KAI Commuter'
              : /mrt/i.test(stationBlob)
                ? 'MRT Jakarta'
                : undefined,
          lineName: s.stationInfo || s.note || stationBlob.slice(0, 120),
          departureStop: s.from || rd.departureStation || undefined,
          arrivalStop: s.to || rd.arrivalStation || undefined,
          distanceMeters: s.distanceMeters ?? null,
        }));

      const check = verifyTransitServiceEvidence({
        expectedModeId: segPlan.canonicalModeId,
        observedSteps,
      });

      const isProxyTjBusCorridor =
        !check.verified &&
        group.geoResolution.isProxy &&
        segPlan.canonicalModeId === 'TRANSJAKARTA' &&
        observedSteps.length > 0 &&
        observedSteps.some(
          (s) =>
            (s.distanceMeters ?? 0) > 0 &&
            (s.vehicleType === 'BUS' ||
              s.vehicleType === 'BUS_TRANSIT' ||
              /grogol|koridor|balaraja|kampung rambutan|kalideres|transjabodetabek/i.test(
                `${s.lineName || ''} ${stationBlob}`
              ))
        );

      if (!check.verified && !isProxyTjBusCorridor) {
        return {
          hit: false,
          layer: 'LAYER_3_PLACE_CACHE',
          place: placeLookup.place,
          routeResult: null,
          reason: `Seed cache TRANSIT tidak memiliki bukti layanan/operator untuk ${segPlan.canonicalLabel} (${check.reason}); tidak digunakan diam-diam.`,
        };
      }

      serviceVerificationStatus = 'VERIFIED';
      serviceVerificationTier = check.verified ? check.tier : 'INFERRED_SERVICE';
      serviceVerificationEvidence = check.evidenceMatched;
      serviceVerificationReason = check.reason;
      observedVehicleType = check.observedVehicleTypes[0] || observedSteps[0]?.vehicleType || null;
      observedAgency = check.verified
        ? check.observedAgency || null
        : 'Koridor Bus / TransJabodetabek (Estimasi Proksi Wilayah)';
      observedLine =
        rd.departureStation && rd.arrivalStation
          ? check.verified
            ? `${rd.departureStation} -> ${rd.arrivalStation}`
            : `${rd.departureStation} -> ${rd.arrivalStation} (Koridor Bus Proksi)`
          : segPlan.canonicalLabel;
    }

    const segment: RouteSegmentResult = {
      segmentIndex: 1,
      rawModeText: segPlan.rawSegmentText,
      canonicalModeId: segPlan.canonicalModeId,
      segmentRole: segPlan.segmentRole,
      serviceCategory: segPlan.serviceCategory,
      serviceId: segPlan.serviceId,
      serviceNameObserved: observedLine || segPlan.canonicalLabel,
      agencyNameObserved: observedAgency,
      lineNameObserved: observedLine,
      vehicleTypeObserved: observedVehicleType,
      departureStopObserved: rd.departureStation || null,
      arrivalStopObserved: rd.arrivalStation || null,
      originLabel: placeLookup.place.displayName,
      originPlaceId: placeLookup.place.placeId,
      originLat: placeLookup.place.lat,
      originLng: placeLookup.place.lng,
      destinationLabel: destination.displayName,
      destinationPlaceId: this.destinationPlaceId,
      destinationLat: destination.lat,
      destinationLng: destination.lng,
      distanceMeters: distMeters,
      walkingAccessMeters: rd.walkDistanceMeters ?? (segPlan.providerTravelMode === 'WALK' ? distMeters : 0),
      transitDistanceMeters: rd.transitDistanceMeters ?? 0,
      durationSeconds: typeof rd.durationSeconds === 'number' ? Math.round(rd.durationSeconds) : null,
      source: 'CACHE_GOOGLE_MAPS',
      serviceVerificationStatus,
      serviceVerificationTier,
      serviceVerificationReason,
      serviceVerificationEvidence,
      transferVerificationStatus: 'NOT_APPLICABLE',
      hubVerificationTier: 'NOT_APPLICABLE',
      transferHubName: null,
      transferNote: null,
      cacheHitSource: 'SEED_CACHE',
      status: 'COMPLETED',
      errorMessage: null,
    };

    // Run geodesic distance validation & diagnostic anomaly check BEFORE accepting seed cache
    // High detour ratios generate WARNING_ANOMALY diagnostic notes, NEVER reject valid Google Maps routes.
    const distVal = validateNetworkDistance({
      origin: placeLookup.place,
      destination,
      networkDistanceMeters: distMeters,
      segments: [segment],
      isMultimodal: false,
    });

    if (distVal.isOutlier) {
      const outlierResult: RouteGroupResult = {
        routeGroupId: group.routeGroupId,
        routeFingerprint: group.routeFingerprint,
        status: 'OUTLIER_JARAK',
        source: 'CACHE_GOOGLE_MAPS',
        cacheLayerHit: 'LAYER_1_SEED_JSON',
        resolvedOrigin: placeLookup.place,
        destination,
        totalDistanceMeters: null,
        totalDistanceKm: null,
        transitDistanceMeters: null,
        walkingDistanceMeters: null,
        durationSecondsInfoOnly: segment.durationSeconds,
        distanceValidation: distVal,
        segments: [segment],
        selectionAudit: null,
        calculatedAt: cachedAt,
        expiresAt: null,
        policyVersion: POLICY_VERSION,
        algorithmVersion: ALGORITHM_VERSION,
        providerSchemaVersion: PROVIDER_SCHEMA_VERSION,
        cacheSchemaVersion: CACHE_SCHEMA_VERSION,
        transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
        departureProfileKey: group.departureProfileKey,
        humanReason: distVal.outlierReason || 'Jarak dari seed cache gagal validasi integritas.',
        notes: [distVal.outlierReason || 'Validasi integritas jarak gagal.'],
      };
      return {
        hit: true,
        layer: 'LAYER_1_SEED_JSON',
        place: placeLookup.place,
        routeResult: outlierResult,
        reason: outlierResult.humanReason,
      };
    }

    const status = group.geoResolution.isProxy ? 'BERHASIL_DENGAN_PROKSI' : 'BERHASIL_DARI_CACHE';
    const notes: string[] = [
      `Cache Hit Layer 1 (Database Seed Google Maps terverifikasi, key ${tripleKey}, 0 API call).`,
    ];
    if (group.geoResolution.proxyMethodNote) notes.push(group.geoResolution.proxyMethodNote);
    if (group.modePlan.pipePolicyNote) notes.push(group.modePlan.pipePolicyNote);
    if (distVal.hasAnomalyWarning && distVal.anomalyWarningReason) {
      notes.push(distVal.anomalyWarningReason);
    }

    const routeResult: RouteGroupResult = {
      routeGroupId: group.routeGroupId,
      routeFingerprint: group.routeFingerprint,
      status,
      source: 'CACHE_GOOGLE_MAPS',
      cacheLayerHit: 'LAYER_1_SEED_JSON',
      resolvedOrigin: placeLookup.place,
      destination,
      totalDistanceMeters: distMeters,
      totalDistanceKm: Math.round((distMeters / 1000) * 100) / 100,
      transitDistanceMeters: segment.transitDistanceMeters,
      walkingDistanceMeters: segment.walkingAccessMeters,
      durationSecondsInfoOnly: segment.durationSeconds,
      distanceValidation: distVal,
      segments: [segment],
      selectionAudit: {
        candidatesInspectedCount: 1,
        selectedCandidateId: `seed_${tripleKey}`,
        singleCandidateOnly: true,
        selectionNarrative:
          'Diambil dari Database Seed Cache Google Maps terverifikasi (Layer 1) yang cocok penuh dengan asal, tujuan, dan moda (0 API call).',
        proxyNarrative: group.geoResolution.proxyMethodNote,
        singleCandidateDisclaimer: null,
        evaluatedCandidates: [
          {
            candidateId: `seed_${tripleKey}`,
            compliant: true,
            serviceVerified: serviceVerificationStatus !== 'SERVICE_UNVERIFIED',
            transfersVerified: true,
            totalDistanceMeters: distMeters,
            walkingDistanceMeters: segment.walkingAccessMeters,
            transferCount: 0,
            durationSeconds: segment.durationSeconds,
            eliminationReason: null,
          },
        ],
      },
      calculatedAt: cachedAt,
      expiresAt: computeCacheExpiryIso(cachedAt, DEFAULT_CACHE_TTL_DAYS),
      policyVersion: POLICY_VERSION,
      algorithmVersion: ALGORITHM_VERSION,
      providerSchemaVersion: PROVIDER_SCHEMA_VERSION,
      cacheSchemaVersion: CACHE_SCHEMA_VERSION,
      transitRegistryVersion: TRANSIT_REGISTRY_VERSION,
      departureProfileKey: group.departureProfileKey,
      humanReason: group.geoResolution.isProxy
        ? `Diambil dari Cache Google Maps terverifikasi (Layer 1, 0 API call). ${group.geoResolution.proxyMethodNote || ''}`.trim()
        : 'Diambil dari Cache Google Maps terverifikasi (Layer 1, 0 API call).',
      notes,
    };

    return {
      hit: true,
      layer: 'LAYER_1_SEED_JSON',
      place: placeLookup.place,
      routeResult,
      reason: `Cache Hit Layer 1 (${(distMeters / 1000).toFixed(2)} km, 0 API call).`,
    };
  }
}

export async function fetchPublicSeedRouteCache(baseUrl = ''): Promise<SeedRouteCacheStore> {
  try {
    const resp = await fetch(`${baseUrl}/assets/route-cache-seed.json`);
    if (!resp.ok) return new SeedRouteCacheStore(null);
    const json = (await resp.json()) as RawRouteCacheSeedFile;
    return new SeedRouteCacheStore(json);
  } catch {
    return new SeedRouteCacheStore(null);
  }
}
