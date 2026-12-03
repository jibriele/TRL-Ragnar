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
 * and multimodal segment sum invariants.
 *
 * Rules:
 * - Geodesic distance is DIAGNOSTIC ONLY — NEVER blocks or auto-truncates a valid Google Maps route!
 * - High detour ratios emit `WARNING_ANOMALY` (`hasAnomalyWarning: true`, `isOutlier: false`) for audit.
 * - Only marks `isOutlier: true` when real arithmetic/coordinate corruption occurs (e.g. multimodal segment sum mismatch or severe coordinate mismatch <0.75x on >=2km).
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
      hasAnomalyWarning: false,
      anomalyWarningFlag: null,
      anomalyWarningReason: null,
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
          hasAnomalyWarning: true,
          anomalyWarningFlag: 'WARNING_ANOMALY',
          anomalyWarningReason: `Inkonsistensi penjumlahan segmen multimoda: total ${Math.round(networkDistanceMeters)} m != jumlah segmen ${segSum} m.`,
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
      hasAnomalyWarning: false,
      anomalyWarningFlag: null,
      anomalyWarningReason: null,
      chainValid: chainCheck.valid,
      chainIssue: chainCheck.issue,
    };
  }

  const detourRatio = Math.round((networkDistanceMeters / straightLineMeters) * 100) / 100;
  const isShorterThanGeodesic = networkDistanceMeters < straightLineMeters * 0.95;
  const isSeverelyShorterThanGeodesic =
    straightLineMeters >= 2000 && networkDistanceMeters < straightLineMeters * 0.75;

  if (isSeverelyShorterThanGeodesic) {
    const reason = `Koordinat/rute tidak konsisten: jarak jaringan (${(networkDistanceMeters / 1000).toFixed(2)} km) jauh lebih pendek (<0.75x) dari garis lurus geodesik (${(straightLineMeters / 1000).toFixed(2)} km).`;
    return {
      straightLineMeters,
      networkDistanceMeters: Math.round(networkDistanceMeters),
      detourRatio,
      isShorterThanGeodesic: true,
      isOutlier: true,
      outlierReason: reason,
      hasAnomalyWarning: true,
      anomalyWarningFlag: 'WARNING_ANOMALY',
      anomalyWarningReason: reason,
      chainValid: chainCheck.valid,
      chainIssue: chainCheck.issue,
    };
  }

  if (isShorterThanGeodesic) {
    const warnMsg = `WARNING_ANOMALY (Diagnostik): Jarak jaringan (${(networkDistanceMeters / 1000).toFixed(2)} km) sedikit lebih pendek dari garis lurus pembanding (${(straightLineMeters / 1000).toFixed(2)} km, rasio ${detourRatio.toFixed(2)}x) — hasil tetap disimpan untuk audit.`;
    return {
      straightLineMeters,
      networkDistanceMeters: Math.round(networkDistanceMeters),
      detourRatio,
      isShorterThanGeodesic: true,
      isOutlier: false,
      outlierReason: null,
      hasAnomalyWarning: true,
      anomalyWarningFlag: 'WARNING_ANOMALY',
      anomalyWarningReason: warnMsg,
      chainValid: chainCheck.valid,
      chainIssue: chainCheck.issue,
    };
  }

  // Diagnostic detour ratio threshold:
  // Emits WARNING_ANOMALY for audit ONLY — NEVER auto-blocks valid Google Maps routes as OUTLIER_JARAK!
  const diagnosticThreshold =
    straightLineMeters >= 3000 ? 2.6 : straightLineMeters >= 800 ? 3.5 : 5.0;
  const hasHighDetourWarning =
    straightLineMeters >= 800
      ? detourRatio > diagnosticThreshold
      : detourRatio > diagnosticThreshold && networkDistanceMeters > 5000;

  const warningReason = hasHighDetourWarning
    ? `WARNING_ANOMALY (Diagnostik): Jarak jaringan ${(networkDistanceMeters / 1000).toFixed(2)} km bernilai ${detourRatio.toFixed(2)}x dari jarak garis lurus pembanding (${(straightLineMeters / 1000).toFixed(2)} km) akibat belokan/akses/satu arah — hasil tetap disimpan valid tanpa dipendekkan.`
    : null;

  return {
    straightLineMeters,
    networkDistanceMeters: Math.round(networkDistanceMeters),
    detourRatio,
    isShorterThanGeodesic: false,
    isOutlier: false,
    outlierReason: null,
    hasAnomalyWarning: hasHighDetourWarning,
    anomalyWarningFlag: hasHighDetourWarning ? 'WARNING_ANOMALY' : null,
    anomalyWarningReason: warningReason,
    chainValid: chainCheck.valid,
    chainIssue: chainCheck.issue,
  };
}
