import {
  ALGORITHM_VERSION,
  PROVIDER_SCHEMA_VERSION,
  TRANSIT_REGISTRY_VERSION,
  type CanonicalPlace,
  type DepartureTimeProfile,
  type NormalizedRespondentRow,
  type RouteGroup,
  type RouteObjectivePolicy,
} from '../domain/types';
import {buildDepartureProfileKey} from './routePolicy';

function stableHashHex(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + ((h1 >>> 5) & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return (
    (h1 >>> 0).toString(16).padStart(8, '0') +
    (h2 >>> 0).toString(16).padStart(8, '0')
  );
}

export function buildPlaceQueryFingerprint(normalizedQuery: string): string {
  const clean = (normalizedQuery || '').trim().toLowerCase().replace(/\s+/g, ' ');
  return `plc_${stableHashHex(clean)}`;
}

/**
 * Canonical Route Fingerprint (Chunk 05 §1 & §7):
 * Includes:
 *  - canonical origin query & origin precision class
 *  - canonical destination placeId/coords
 *  - ordered canonical mode & service plan
 *  - departure time profile
 *  - policy version, algorithm version, transit registry version, provider schema version
 * STRICTLY EXCLUDES:
 *  - API key, project key, credential, respondent PII, UI state!
 */
export function buildRouteFingerprint(params: {
  normalizedOriginQuery: string;
  originPrecision: string;
  destination: CanonicalPlace;
  orderedModeSignature: string;
  departureProfile: DepartureTimeProfile;
  policy: RouteObjectivePolicy;
}): string {
  const payload = [
    `orig:${(params.normalizedOriginQuery || '').trim().toLowerCase()}`,
    `prec:${params.originPrecision}`,
    `dest:${params.destination.placeId || `${params.destination.lat.toFixed(5)},${params.destination.lng.toFixed(5)}`}`,
    `mode:${params.orderedModeSignature}`,
    `dep:${buildDepartureProfileKey(params.departureProfile)}`,
    `pol:${params.policy.policyVersion}`,
    `alg:${ALGORITHM_VERSION}`,
    `reg:${TRANSIT_REGISTRY_VERSION}`,
    `prov:${PROVIDER_SCHEMA_VERSION}`,
  ].join('||');
  return `rfp_${stableHashHex(payload)}`;
}

export function buildSegmentPlaceKey(
  place: Pick<CanonicalPlace, 'placeId' | 'lat' | 'lng'>
): string {
  const idPart = place.placeId ? place.placeId.trim() : 'coord';
  return `${idPart}@${place.lat.toFixed(5)},${place.lng.toFixed(5)}`;
}

export function buildSegmentFingerprint(params: {
  origin: Pick<CanonicalPlace, 'placeId' | 'lat' | 'lng'>;
  destination: Pick<CanonicalPlace, 'placeId' | 'lat' | 'lng'>;
  canonicalModeId: string;
  serviceId: string | null;
  departureProfileKey: string;
}): string {
  const originKey = buildSegmentPlaceKey(params.origin);
  const destinationKey = buildSegmentPlaceKey(params.destination);
  const payload = [
    `so:${originKey}`,
    `sd:${destinationKey}`,
    `m:${params.canonicalModeId}`,
    `s:${params.serviceId || 'none'}`,
    `d:${params.departureProfileKey}`,
    `a:${ALGORITHM_VERSION}`,
    `r:${TRANSIT_REGISTRY_VERSION}`,
  ].join('||');
  return `sfp_${stableHashHex(payload)}`;
}

export function buildOrderedModeSignature(row: NormalizedRespondentRow): string {
  if (row.modePlan.segments.length === 0) {
    return `EMPTY:${row.modePlan.decisionCategory}`;
  }
  const segSig = row.modePlan.segments
    .map(
      (s) =>
        `${s.segmentIndex}:${s.canonicalModeId}:${s.serviceId || 'none'}:${s.providerTravelMode || 'none'}`
    )
    .join('>');
  return `${row.modePlan.decisionCategory}|${segSig}`;
}

/**
 * Evaluates whether a RouteGroup is strictly eligible for Compute Route Matrix.
 * Disqualifies:
 *  - Any TRANSIT route (loses operator/corridor/stop identity!)
 *  - Any multimodal sequential route (requires segment-level transfer verification!)
 *  - Any unresolved / review-held route
 *  - Any route needing alternative route inspection for shortest-distance tie-breaking
 *    (Matrix only returns default route, whereas Compute Routes returns alternatives/SHORTER_DISTANCE).
 * Note: For single-mode homogeneous DRIVE / TWO_WHEELER / WALK with verified origin where
 * matrix is explicitly allowed, marks eligibility honestly.
 */
export function evaluateMatrixEligibility(group: Pick<RouteGroup, 'isEligibleForApi' | 'modePlan' | 'geoResolution'>): {
  eligible: boolean;
  reason: string | null;
} {
  if (!group.isEligibleForApi) {
    return {
      eligible: false,
      reason: 'Rute ditahan untuk review atau origin belum terpecahkan.',
    };
  }
  if (group.modePlan.isMultimodal) {
    return {
      eligible: false,
      reason:
        'Multimoda berurutan wajib dihitung per segmen dengan validasi simpul transfer (Compute Routes).',
    };
  }
  const seg = group.modePlan.segments[0];
  if (!seg || !seg.providerTravelMode) {
    return {eligible: false, reason: 'Moda belum terpecahkan.'};
  }
  if (seg.isTransit || seg.providerTravelMode === 'TRANSIT') {
    return {
      eligible: false,
      reason:
        'Rute TRANSIT dilarang memakai Route Matrix karena Matrix tidak mengembalikan bukti operator/jalur/halte.',
    };
  }
  if (
    seg.providerTravelMode === 'DRIVE' ||
    seg.providerTravelMode === 'TWO_WHEELER' ||
    seg.providerTravelMode === 'WALK'
  ) {
    return {eligible: true, reason: null};
  }
  return {
    eligible: false,
    reason: `Mode ${seg.providerTravelMode} dihitung via Compute Routes untuk transparansi kandidat.`,
  };
}

/**
 * Deduplicates respondent rows into unique RouteGroups based on canonical Route Fingerprint.
 * Attaches `routeGroupId` and `routeFingerprint` onto cloned normalized rows without mutating rawCells.
 */
export function buildRouteGroupsFromRows(params: {
  rows: NormalizedRespondentRow[];
  destination: CanonicalPlace;
  departureProfile: DepartureTimeProfile;
  policy: RouteObjectivePolicy;
}): {
  rows: NormalizedRespondentRow[];
  routeGroups: RouteGroup[];
} {
  const depKey = buildDepartureProfileKey(params.departureProfile);
  const groupByFp = new Map<string, RouteGroup>();
  const orderedGroups: RouteGroup[] = [];

  const updatedRows = params.rows.map((row) => {
    const modeSig = buildOrderedModeSignature(row);
    const originKey =
      row.geoResolution.normalizedQuery ||
      `UNRESOLVED::${row.geoResolution.originRawCombined || row.respondentId}`;

    const fp = buildRouteFingerprint({
      normalizedOriginQuery: originKey,
      originPrecision: row.geoResolution.precisionClass,
      destination: params.destination,
      orderedModeSignature: modeSig,
      departureProfile: params.departureProfile,
      policy: params.policy,
    });

    let group = groupByFp.get(fp);
    if (!group) {
      const routeGroupId = `RG-${String(orderedGroups.length + 1).padStart(4, '0')}`;
      const geoBlocked =
        row.geoResolution.isBlockedPlaceholder ||
        row.geoResolution.precisionClass === 'UNRESOLVED' ||
        row.geoResolution.requiresReview;
      const modeBlocked =
        row.modePlan.decisionCategory === 'AMBIGUOUS' ||
        row.modePlan.decisionCategory === 'UNRESOLVED' ||
        row.modePlan.segments.length === 0 ||
        row.modePlan.segments.some((s) => !s.providerTravelMode);

      const isEligibleForApi = !geoBlocked && !modeBlocked;
      const ineligibleReason = geoBlocked
        ? row.geoResolution.reviewReason || row.geoResolution.blockReason || 'Lokasi asal perlu klarifikasi.'
        : modeBlocked
          ? row.modePlan.reviewReason || 'Moda perjalanan ambigu atau belum teridentifikasi.'
          : null;

      const matrixEval = evaluateMatrixEligibility({
        isEligibleForApi,
        modePlan: row.modePlan,
        geoResolution: row.geoResolution,
      });

      group = {
        routeGroupId,
        routeFingerprint: fp,
        respondentIds: [],
        respondentRowIndices: [],
        respondentCount: 0,
        originRawSample: row.geoResolution.originRawCombined || row.originRaw,
        geoResolution: row.geoResolution,
        modePlan: row.modePlan,
        destinationPlaceId: params.destination.placeId,
        departureProfileKey: depKey,
        isEligibleForApi,
        ineligibleReason,
        matrixEligible: matrixEval.eligible,
        matrixDisqualificationReason: matrixEval.reason,
      };
      groupByFp.set(fp, group);
      orderedGroups.push(group);
    }

    group.respondentIds.push(row.respondentId);
    group.respondentRowIndices.push(row.rowIndex);
    group.respondentCount = group.respondentRowIndices.length;

    return {
      ...row,
      routeGroupId: group.routeGroupId,
      routeFingerprint: fp,
    };
  });

  return {
    rows: updatedRows,
    routeGroups: orderedGroups,
  };
}
