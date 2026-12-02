import type {
  CanonicalPlace,
  DistanceValidationAudit,
  RouteSegmentResult,
} from '../domain/types';

/**
 * Computes WGS-84 Haversine geodesic straight-line distance in integer meters.
 *
 * CRITICAL METHODOLOGY GUARD (MASTER COMMAND §8–§9):
 * This value is strictly a DIAGNOSTIC VALIDATION REFERENCE to catch impossible
 * network distances (< straight-line) or anomalous distance outliers (e.g. 42.986 km
 * for a ~10–12 km Jakarta trip). It MUST NEVER be stored or exported as travel distance!
 */
export function computeGeodesicMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const R = 6_371_000; // Earth mean radius in meters
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return Math.round(R * c);
}

/**
 * Formats integer meters into kilometers rounded to 2 decimal places (`meter / 1000`).
 */
export function metersToKm2Decimals(meters: number | null | undefined): number | null {
  if (meters === null || meters === undefined || !Number.isFinite(meters) || meters <= 0) {
    return null;
  }
  return Math.round((meters / 1000) * 100) / 100;
}

function sameGeoPoint(
  placeIdA?: string | null,
  latA?: number | null,
  lngA?: number | null,
  labelA?: string | null,
  placeIdB?: string | null,
  latB?: number | null,
  lngB?: number | null,
  labelB?: string | null
): boolean {
  if (placeIdA && placeIdB && placeIdA === placeIdB) return true;
  if (
    typeof latA === 'number' &&
    typeof lngA === 'number' &&
    typeof latB === 'number' &&
    typeof lngB === 'number'
  ) {
    const dist = computeGeodesicMeters(latA, lngA, latB, lngB);
    if (dist <= 150) return true;
  }
  const normA = (labelA || '').trim().toLowerCase();
  const normB = (labelB || '').trim().toLowerCase();
  return Boolean(normA && normB && normA === normB);
}

/**
 * Validates strict multimodal sequential chaining invariants (MASTER COMMAND §6):
 * 1. Segment i destination MUST match Segment i+1 origin (by Place ID, coordinates <=150m, or hub identity).
 * 2. Intermediate segments MUST NOT reach the final destination (Kampus Trisakti) and then loop back out!
 * 3. No segment may start and end at the exact same point (zero-loop).
 */
export function validateMultimodalSegmentChain(params: {
  segments: RouteSegmentResult[];
  finalDestination: CanonicalPlace;
}): {valid: boolean; issue: string | null} {
  const {segments, finalDestination} = params;
  if (segments.length <= 1) {
    return {valid: true, issue: null};
  }

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const isLast = i === segments.length - 1;

    // 1. Check self-loop (origin === destination on same segment)
    if (
      sameGeoPoint(
        seg.originPlaceId,
        seg.originLat,
        seg.originLng,
        seg.originLabel,
        seg.destinationPlaceId,
        seg.destinationLat,
        seg.destinationLng,
        seg.destinationLabel
      )
    ) {
      return {
        valid: false,
        issue: `Rantai multimoda tidak valid: Segmen ${seg.segmentIndex} (${seg.rawModeText}) memiliki asal dan tujuan yang sama ("${seg.originLabel}").`,
      };
    }

    // 2. Intermediate segment MUST NOT prematurely terminate at final destination (Kampus Trisakti loop bug!)
    if (
      !isLast &&
      sameGeoPoint(
        seg.destinationPlaceId,
        seg.destinationLat,
        seg.destinationLng,
        seg.destinationLabel,
        finalDestination.placeId,
        finalDestination.lat,
        finalDestination.lng,
        finalDestination.displayName
      )
    ) {
      return {
        valid: false,
        issue: `Rantai multimoda berputar (loop): Segmen ${seg.segmentIndex} berhenti di tujuan akhir (${finalDestination.displayName}) sebelum segmen berikutnya.`,
      };
    }

    // 3. Continuity: Segment i destination MUST equal Segment i+1 origin
    if (!isLast) {
      const next = segments[i + 1];
      const connected = sameGeoPoint(
        seg.destinationPlaceId,
        seg.destinationLat,
        seg.destinationLng,
        seg.destinationLabel,
        next.originPlaceId,
        next.originLat,
        next.originLng,
        next.originLabel
      );
      if (!connected) {
        return {
          valid: false,
          issue: `Rantai multimoda terputus/melompat antara Segmen ${seg.segmentIndex} (tujuan "${seg.destinationLabel}") dan Segmen ${next.segmentIndex} (asal "${next.originLabel}").`,
        };
      }
    }
  }

  return {valid: true, issue: null};
}

/**
 * Validates computed network distance against WGS-84 geodesic straight-line reference
 * and multimodal segment sum invariants (MASTER COMMAND §9).
 *
 * Rules:
 * - Never auto-truncates or shortens an outlier! Holds it as `isOutlier: true` (`OUTLIER_JARAK`) for audit.
 * - Flags if `networkMeters < straightLineMeters * 0.95` (impossible shorter than straight line).
 * - Flags if `detourRatio > 2.6` for trips with geodesic >= 3 km (or `> 3.6` for shorter trips >= 800m).
 * - Checks multimodal sum equality (total === exact sum of segment distances).
 */
export function validateNetworkDistance(params: {
  origin: CanonicalPlace | null;
  destination: CanonicalPlace;
  networkDistanceMeters: number | null;
  segments: RouteSegmentResult[];
  isMultimodal: boolean;
}): DistanceValidationAudit {
  const {origin, destination, networkDistanceMeters, segments, isMultimodal} = params;

  const chainCheck = validateMultimodalSegmentChain({
    segments,
    finalDestination: destination,
  });

  const straightLineMeters =
    origin &&
    Number.isFinite(origin.lat) &&
    Number.isFinite(origin.lng) &&
    Number.isFinite(destination.lat) &&
    Number.isFinite(destination.lng)
      ? computeGeodesicMeters(origin.lat, origin.lng, destination.lat, destination.lng)
      : null;

  if (
    networkDistanceMeters === null ||
    !Number.isFinite(networkDistanceMeters) ||
    networkDistanceMeters <= 0
  ) {
    return {
      straightLineMeters,
      networkDistanceMeters: null,
      detourRatio: null,
      isShorterThanGeodesic: false,
      isOutlier: false,
      outlierReason: null,
      chainValid: chainCheck.valid,
      chainIssue: chainCheck.issue,
    };
  }

  // Verify exact multimodal segment sum (zero double counting)
  if (isMultimodal && segments.length > 1) {
    const completeSegs = segments.every(
      (s) => s.status === 'COMPLETED' && s.distanceMeters !== null && s.distanceMeters > 0
    );
    if (completeSegs) {
      const segSum = segments.reduce((acc, s) => acc + Math.round(s.distanceMeters || 0), 0);
      if (Math.abs(segSum - Math.round(networkDistanceMeters)) > 5) {
        return {
          straightLineMeters,
          networkDistanceMeters: Math.round(networkDistanceMeters),
          detourRatio:
            straightLineMeters && straightLineMeters > 0
              ? Math.round((networkDistanceMeters / straightLineMeters) * 100) / 100
              : null,
          isShorterThanGeodesic: false,
          isOutlier: true,
          outlierReason: `Inkonsistensi penjumlahan segmen multimoda: total ${Math.round(networkDistanceMeters)} m != jumlah segmen ${segSum} m.`,
          chainValid: chainCheck.valid,
          chainIssue: chainCheck.issue,
        };
      }
    }
  }

  if (straightLineMeters === null || straightLineMeters < 250) {
    return {
      straightLineMeters,
      networkDistanceMeters: Math.round(networkDistanceMeters),
      detourRatio: null,
      isShorterThanGeodesic: false,
      isOutlier: false,
      outlierReason: null,
      chainValid: chainCheck.valid,
      chainIssue: chainCheck.issue,
    };
  }

  const detourRatio = Math.round((networkDistanceMeters / straightLineMeters) * 100) / 100;
  const isShorterThanGeodesic = networkDistanceMeters < straightLineMeters * 0.95;

  if (isShorterThanGeodesic) {
    return {
      straightLineMeters,
      networkDistanceMeters: Math.round(networkDistanceMeters),
      detourRatio,
      isShorterThanGeodesic: true,
      isOutlier: true,
      outlierReason: `Jarak jaringan (${(networkDistanceMeters / 1000).toFixed(2)} km) lebih pendek daripada jarak garis lurus geodesik (${(straightLineMeters / 1000).toFixed(2)} km) — ditahan untuk audit.`,
      chainValid: chainCheck.valid,
      chainIssue: chainCheck.issue,
    };
  }

  // Outlier threshold:
  // - >= 3 km straight-line: >2.6x geodesic (catches e.g. 42.986 km for ~10-12 km Kalideres->Trisakti!)
  // - 800m..3 km straight-line: >3.6x geodesic
  // - 250m..800m straight-line: >6.0x geodesic AND >5 km (catches e.g. 52 km for a 0.76 km Grogol trip!)
  const maxAllowedRatio =
    straightLineMeters >= 3000 ? 2.6 : straightLineMeters >= 800 ? 3.6 : 6.0;
  const isOutlier =
    straightLineMeters >= 800
      ? detourRatio > maxAllowedRatio
      : detourRatio > maxAllowedRatio && networkDistanceMeters > 5000;

  return {
    straightLineMeters,
    networkDistanceMeters: Math.round(networkDistanceMeters),
    detourRatio,
    isShorterThanGeodesic: false,
    isOutlier,
    outlierReason: isOutlier
      ? `OUTLIER_JARAK: Jarak jaringan ${(networkDistanceMeters / 1000).toFixed(2)} km bernilai ${detourRatio.toFixed(2)}x dari jarak garis lurus pembanding (${(straightLineMeters / 1000).toFixed(2)} km). Hasil ditahan untuk audit asal/rute — tidak dipendekkan otomatis.`
      : null,
    chainValid: chainCheck.valid,
    chainIssue: chainCheck.issue,
  };
}
