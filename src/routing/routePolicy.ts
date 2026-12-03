import {
  POLICY_VERSION,
  type CandidateSelectionAudit,
  type CanonicalPlace,
  type DepartureTimeProfile,
  type EvaluatedCandidateRecord,
  type GeographicResolution,
  type ModeDecisionCategory,
  type OutputCalculationStatus,
  type RespondentModePlan,
  type RouteCandidateInput,
  type RouteObjectivePolicy,
  type RouteSegmentResult,
} from '../domain/types';
import {verifyTransitServiceEvidence} from '../intelligence/transitRegistry';
import {validateMultimodalSegmentChain} from './distanceValidation';

export const NARRATIVE_EXPLICIT_SHORTEST =
  'Rute dipilih karena sesuai moda responden dan memiliki jarak jaringan terpendek di antara kandidat yang sesuai.';
export const NARRATIVE_INFERRED_SHORTEST =
  'Moda responden bersifat generik; rute dipilih dari kandidat layanan yang tersedia dengan jarak jaringan terpendek.';
export const NARRATIVE_PROXY_DISCLAIMER =
  'Jarak dihitung dari titik proksi administratif, bukan alamat aktual responden.';
export const NARRATIVE_SINGLE_CANDIDATE_ONLY =
  'Provider hanya mengembalikan 1 kandidat rute valid sehingga pemilihan berbasis jarak terpendek diterapkan pada 1 kandidat tersebut.';

export const DEFAULT_ROUTE_OBJECTIVE_POLICY: RouteObjectivePolicy = {
  policyVersion: POLICY_VERSION,
  primaryObjective: 'RESPONDENT_COMPLIANCE',
  secondaryObjective: 'MINIMUM_TOTAL_NETWORK_DISTANCE',
  distanceTieToleranceMeters: 50,
  tieBreakerOrder: [
    'FEWER_TRANSFERS',
    'LESS_WALKING',
    'DURATION_INFO_ONLY',
    'DETERMINISTIC_ID',
  ],
  durationOptimization: false,
  modeSubstitution: false,
  explicitSequencePreservation: true,
  pipeSelectionRule: 'FIRST_OPTION',
  ambiguousSeparatorPolicy: 'REVIEW',
  genericPrivateVehiclePolicy: 'AMBIGUOUS_REVIEW',
  proxyLabelRequired: true,
  aiDisambiguationEnabled: false,
};

export const DEFAULT_DEPARTURE_PROFILES: Record<string, DepartureTimeProfile> = {
  UNSPECIFIED_PROVIDER_DEFAULT: {
    mode: 'UNSPECIFIED_PROVIDER_DEFAULT',
    label: 'Default Provider (Tanpa Waktu Spesifik)',
    timezone: 'Asia/Jakarta',
    representativeIsoTime: null,
    methodologyNote:
      'Tidak menetapkan waktu keberangkatan spesifik; hasil transit mengikuti jadwal default provider.',
  },
  REPRESENTATIVE_WEEKDAY_MORNING: {
    mode: 'REPRESENTATIVE_RESEARCH_TIME',
    label: 'Waktu Representatif Penelitian (Selasa 07:30 WIB)',
    timezone: 'Asia/Jakarta',
    representativeIsoTime: '2026-12-08T07:30:00+07:00',
    methodologyNote:
      'Waktu keberangkatan representatif penelitian (Selasa 07:30 WIB) — bukan asumsi jam berangkat aktual masing-masing responden.',
  },
  REPRESENTATIVE_WEEKDAY_MIDDAY: {
    mode: 'REPRESENTATIVE_RESEARCH_TIME',
    label: 'Waktu Representatif Penelitian (Rabu 10:00 WIB)',
    timezone: 'Asia/Jakarta',
    representativeIsoTime: '2026-12-09T10:00:00+07:00',
    methodologyNote:
      'Waktu keberangkatan representatif siang hari (Rabu 10:00 WIB) — bukan asumsi jam berangkat aktual responden.',
  },
};

export function buildDepartureProfileKey(profile: DepartureTimeProfile): string {
  return `${profile.mode}::${profile.representativeIsoTime || 'DEFAULT'}`;
}

/**
 * Evaluates and ranks route candidates strictly following:
 *   1. PRIMARY: RESPONDENT_COMPLIANCE (mode + specific transit service evidence + transfers verified)
 *   2. SECONDARY: MINIMUM_TOTAL_NETWORK_DISTANCE (shortest valid network distance, NEVER straight-line)
 *   3. TIE-BREAKERS (when distance difference <= tolerance):
 *      FEWER_TRANSFERS -> LESS_WALKING -> DURATION_INFO_ONLY -> DETERMINISTIC_ID
 *
 * Duration is NEVER the primary objective.
 * Modes are NEVER substituted to get shorter distance or faster duration.
 */
export function selectBestRouteCandidate(params: {
  modePlan: RespondentModePlan;
  geoResolution: GeographicResolution;
  candidates: RouteCandidateInput[];
  destination?: CanonicalPlace;
  policy?: RouteObjectivePolicy;
  successStatusOverride?: 'BERHASIL' | 'BERHASIL_GOOGLE_MAPS';
}): {
  selected: RouteCandidateInput | null;
  status: OutputCalculationStatus;
  audit: CandidateSelectionAudit;
  humanReason: string;
} {
  const policy = params.policy ?? DEFAULT_ROUTE_OBJECTIVE_POLICY;
  const {modePlan, geoResolution, candidates, destination} = params;
  const proxyNarrative = geoResolution.isProxy ? NARRATIVE_PROXY_DISCLAIMER : null;

  if (modePlan.decisionCategory === 'AMBIGUOUS' || modePlan.decisionCategory === 'UNRESOLVED') {
    return {
      selected: null,
      status: 'PERLU_REVIEW',
      audit: {
        candidatesInspectedCount: candidates.length,
        selectedCandidateId: null,
        singleCandidateOnly: false,
        selectionNarrative: modePlan.reviewReason || 'Moda responden ambigu atau belum teridentifikasi.',
        proxyNarrative,
        singleCandidateDisclaimer: null,
        evaluatedCandidates: [],
      },
      humanReason: modePlan.reviewReason || 'Moda responden ambigu atau belum teridentifikasi.',
    };
  }

  if (candidates.length === 0) {
    return {
      selected: null,
      status: 'MODE_TIDAK_TERSEDIA',
      audit: {
        candidatesInspectedCount: 0,
        selectedCandidateId: null,
        singleCandidateOnly: false,
        selectionNarrative:
          'Tidak ada kandidat rute yang dikembalikan provider untuk moda responden ini.',
        proxyNarrative,
        singleCandidateDisclaimer: null,
        evaluatedCandidates: [],
      },
      humanReason:
        'Moda responden tidak tersedia pada jaringan provider untuk pasangan asal-tujuan ini (tidak dilakukan substitusi moda).',
    };
  }

  const primarySeg =
    modePlan.segments.find((s) => s.segmentRole === 'MAIN_MODE') ?? modePlan.segments[0];
  const evaluated: EvaluatedCandidateRecord[] = [];
  const validCandidates: Array<{
    candidate: RouteCandidateInput;
    distanceMeters: number;
    walkingMeters: number;
  }> = [];

  let anyServiceUnverified = false;
  let anyTransferUnverified = false;
  let anyIncompleteSegment = false;

  for (const cand of candidates) {
    // 1. If multimodal with segments, inspect transfer verification and non-looping continuity FIRST
    // so unverified transfers (e.g. M-016 TransJakarta -> Mikrotrans -> Ojol) are NEVER misclassified or looped!
    if (modePlan.isMultimodal && cand.segments) {
      const unverifiedTransfer = cand.segments.some(
        (s) => s.transferVerificationStatus === 'TRANSFER_BELUM_TERVERIFIKASI'
      );
      if (unverifiedTransfer) {
        anyTransferUnverified = true;
        evaluated.push({
          candidateId: cand.candidateId,
          compliant: false,
          serviceVerified: true,
          transfersVerified: false,
          totalDistanceMeters: null,
          walkingDistanceMeters: cand.walkingDistanceMeters,
          transferCount: cand.transferCount,
          durationSeconds: cand.durationSeconds,
          eliminationReason:
            'Simpul transfer antar-segmen belum terverifikasi (TRANSFER_BELUM_TERVERIFIKASI); jarak tidak dijumlahkan.',
        });
        continue;
      }

      if (destination) {
        const chainCheck = validateMultimodalSegmentChain({
          segments: cand.segments,
          finalDestination: destination,
        });
        if (!chainCheck.valid) {
          anyTransferUnverified = true;
          evaluated.push({
            candidateId: cand.candidateId,
            compliant: false,
            serviceVerified: true,
            transfersVerified: false,
            totalDistanceMeters: null,
            walkingDistanceMeters: cand.walkingDistanceMeters,
            transferCount: cand.transferCount,
            durationSeconds: cand.durationSeconds,
            eliminationReason: chainCheck.issue || 'Rantai segmen multimoda terputus atau berputar.',
          });
          continue;
        }
      }

      const missingSeg = cand.segments.some(
        (s) => s.status !== 'COMPLETED' || s.distanceMeters === null || s.distanceMeters <= 0
      );
      if (missingSeg || cand.segments.length < modePlan.segments.length) {
        anyIncompleteSegment = true;
        evaluated.push({
          candidateId: cand.candidateId,
          compliant: false,
          serviceVerified: false,
          transfersVerified: false,
          totalDistanceMeters: null,
          walkingDistanceMeters: cand.walkingDistanceMeters,
          transferCount: cand.transferCount,
          durationSeconds: cand.durationSeconds,
          eliminationReason:
            'Sebagian segmen multimoda gagal atau tidak memiliki jarak valid (INCOMPLETE).',
        });
        continue;
      }

      const unverifiedServiceSeg = cand.segments.find(
        (s) => s.serviceVerificationStatus === 'SERVICE_UNVERIFIED'
      );
      if (unverifiedServiceSeg) {
        anyServiceUnverified = true;
        const missingMsg = unverifiedServiceSeg.serviceMissingEvidence?.join(' ') || '';
        evaluated.push({
          candidateId: cand.candidateId,
          compliant: false,
          serviceVerified: false,
          serviceVerificationTier: unverifiedServiceSeg.serviceVerificationTier || 'SERVICE_UNVERIFIED',
          transfersVerified: true,
          hubVerificationTier: unverifiedServiceSeg.hubVerificationTier || 'NOT_APPLICABLE',
          totalDistanceMeters: cand.totalDistanceMeters,
          walkingDistanceMeters: cand.walkingDistanceMeters,
          transferCount: cand.transferCount,
          durationSeconds: cand.durationSeconds,
          eliminationReason: `Layanan transit pada segmen ${unverifiedServiceSeg.segmentIndex} (${unverifiedServiceSeg.rawModeText}) belum terverifikasi (SERVICE_UNVERIFIED). ${missingMsg}`.trim(),
        });
        continue;
      }
    }

    // 2. Validate total network distance exists and is positive
    if (
      cand.totalDistanceMeters === null ||
      !Number.isFinite(cand.totalDistanceMeters) ||
      cand.totalDistanceMeters <= 0
    ) {
      anyIncompleteSegment = true;
      evaluated.push({
        candidateId: cand.candidateId,
        compliant: false,
        serviceVerified: false,
        serviceVerificationTier: 'NOT_APPLICABLE',
        transfersVerified: false,
        hubVerificationTier: 'NOT_APPLICABLE',
        totalDistanceMeters: cand.totalDistanceMeters,
        walkingDistanceMeters: cand.walkingDistanceMeters,
        transferCount: cand.transferCount,
        durationSeconds: cand.durationSeconds,
        eliminationReason:
          'Jarak jaringan tidak tersedia / tidak lengkap dari provider (dilarang mengganti dengan garis lurus).',
      });
      continue;
    }

    let candServiceTier: EvaluatedCandidateRecord['serviceVerificationTier'] = 'NOT_APPLICABLE';
    if (!modePlan.isMultimodal && primarySeg) {
      // Single-segment mode compliance check
      if (
        primarySeg.providerTravelMode &&
        cand.providerTravelMode !== primarySeg.providerTravelMode
      ) {
        evaluated.push({
          candidateId: cand.candidateId,
          compliant: false,
          serviceVerified: false,
          serviceVerificationTier: 'SERVICE_UNVERIFIED',
          transfersVerified: true,
          totalDistanceMeters: cand.totalDistanceMeters,
          walkingDistanceMeters: cand.walkingDistanceMeters,
          transferCount: cand.transferCount,
          durationSeconds: cand.durationSeconds,
          eliminationReason: `Mode kandidat (${cand.providerTravelMode}) tidak sesuai moda responden (${primarySeg.providerTravelMode}); substitusi moda dilarang.`,
        });
        continue;
      }

      if (primarySeg.requiresServiceVerification) {
        const svcCheck = verifyTransitServiceEvidence({
          expectedModeId: primarySeg.canonicalModeId,
          observedSteps: cand.observedSteps,
        });
        const isProxyTjBusCorridor =
          !svcCheck.verified &&
          geoResolution.isProxy &&
          primarySeg.canonicalModeId === 'TRANSJAKARTA' &&
          cand.observedSteps.some(
            (s) =>
              s.travelMode === 'TRANSIT' &&
              (s.distanceMeters ?? 0) > 0 &&
              (s.vehicleType === 'BUS' ||
                s.vehicleType === 'BUS_TRANSIT' ||
                /bus|koridor|transjabodetabek|grogol|balaraja|rambutan|kalideres/i.test(
                  `${s.agencyName || ''} ${s.lineName || ''} ${s.arrivalStop || ''}`
                ))
          );

        if (!svcCheck.verified && !isProxyTjBusCorridor) {
          anyServiceUnverified = true;
          evaluated.push({
            candidateId: cand.candidateId,
            compliant: false,
            serviceVerified: false,
            serviceVerificationTier: svcCheck.tier,
            transfersVerified: true,
            totalDistanceMeters: cand.totalDistanceMeters,
            walkingDistanceMeters: cand.walkingDistanceMeters,
            transferCount: cand.transferCount,
            durationSeconds: cand.durationSeconds,
            eliminationReason: svcCheck.reason,
          });
          continue;
        }
        candServiceTier = svcCheck.verified ? svcCheck.tier : 'INFERRED_SERVICE';
      }
    } else if (modePlan.isMultimodal && cand.segments) {
      const mainExecuted = cand.segments.find((s) => s.segmentRole === 'MAIN_MODE') ?? cand.segments[0];
      candServiceTier = mainExecuted?.serviceVerificationTier ?? 'NOT_APPLICABLE';
    }

    evaluated.push({
      candidateId: cand.candidateId,
      compliant: true,
      serviceVerified: true,
      serviceVerificationTier: candServiceTier,
      transfersVerified: true,
      totalDistanceMeters: cand.totalDistanceMeters,
      walkingDistanceMeters: cand.walkingDistanceMeters,
      transferCount: cand.transferCount,
      durationSeconds: cand.durationSeconds,
      eliminationReason: null,
    });
    validCandidates.push({
      candidate: cand,
      distanceMeters: cand.totalDistanceMeters,
      walkingMeters: cand.walkingDistanceMeters ?? 0,
    });
  }

  const evaluatedHubCandidates = candidates.flatMap((c) => c.evaluatedHubCandidates || []);

  if (validCandidates.length === 0) {
    let status: OutputCalculationStatus = 'MODE_TIDAK_TERSEDIA';
    let reason =
      'Tidak ada kandidat rute yang mematuhi moda/layanan responden (tidak dilakukan substitusi moda).';
    if (anyTransferUnverified) {
      status = 'TRANSFER_BELUM_TERVERIFIKASI';
      reason =
        'Rute multimoda memiliki simpul transfer belum terverifikasi atau rantai segmen tidak kontinu/berputar; jarak tidak dijumlahkan.';
    } else if (anyServiceUnverified) {
      status = 'SERVICE_UNVERIFIED';
      const firstReason = evaluated.find((e) => !e.serviceVerified && e.eliminationReason)?.eliminationReason;
      reason =
        firstReason ||
        'Kandidat rute dari provider tidak memiliki bukti operator/layanan transit yang sesuai moda responden (SERVICE_UNVERIFIED).';
    } else if (anyIncompleteSegment) {
      status = 'INCOMPLETE';
      reason =
        'Perhitungan tidak lengkap karena ada segmen tanpa jarak jaringan valid (tidak diganti garis lurus).';
    }

    return {
      selected: null,
      status,
      audit: {
        candidatesInspectedCount: candidates.length,
        selectedCandidateId: null,
        singleCandidateOnly: false,
        selectionNarrative: reason,
        proxyNarrative,
        singleCandidateDisclaimer: null,
        evaluatedCandidates: evaluated,
        evaluatedHubCandidates: evaluatedHubCandidates.length > 0 ? evaluatedHubCandidates : undefined,
      },
      humanReason: reason,
    };
  }

  // Secondary objective: MINIMUM_TOTAL_NETWORK_DISTANCE, then deterministic tie-breakers
  const tol = policy.distanceTieToleranceMeters;
  validCandidates.sort((a, b) => {
    const distDiff = a.distanceMeters - b.distanceMeters;
    if (Math.abs(distDiff) > tol) {
      return distDiff;
    }
    // Within distance tie tolerance -> apply tie-breaker hierarchy
    const transferDiff = a.candidate.transferCount - b.candidate.transferCount;
    if (transferDiff !== 0) return transferDiff;

    const walkDiff = a.walkingMeters - b.walkingMeters;
    if (walkDiff !== 0) return walkDiff;

    const durA = a.candidate.durationSeconds ?? Number.MAX_SAFE_INTEGER;
    const durB = b.candidate.durationSeconds ?? Number.MAX_SAFE_INTEGER;
    if (durA !== durB) return durA - durB;

    return a.candidate.candidateId.localeCompare(b.candidate.candidateId);
  });

  const winner = validCandidates[0].candidate;
  const singleCandidateOnly = candidates.length === 1;
  const baseNarrative =
    modePlan.decisionCategory === 'INFERRED'
      ? NARRATIVE_INFERRED_SHORTEST
      : NARRATIVE_EXPLICIT_SHORTEST;
  const singleCandidateDisclaimer = singleCandidateOnly
    ? NARRATIVE_SINGLE_CANDIDATE_ONLY
    : null;

  const finalStatus: OutputCalculationStatus = geoResolution.isProxy
    ? 'BERHASIL_DENGAN_PROKSI'
    : (params.successStatusOverride ?? 'BERHASIL_GOOGLE_MAPS');

  const humanReasonParts = [baseNarrative];
  if (proxyNarrative) humanReasonParts.push(proxyNarrative);
  if (singleCandidateDisclaimer) humanReasonParts.push(singleCandidateDisclaimer);

  return {
    selected: winner,
    status: finalStatus,
    audit: {
      candidatesInspectedCount: candidates.length,
      selectedCandidateId: winner.candidateId,
      singleCandidateOnly,
      selectionNarrative: baseNarrative,
      proxyNarrative,
      singleCandidateDisclaimer,
      evaluatedCandidates: evaluated,
      evaluatedHubCandidates: evaluatedHubCandidates.length > 0 ? evaluatedHubCandidates : undefined,
    },
    humanReason: humanReasonParts.join(' '),
  };
}

/**
 * Sums multimodal segment distances strictly without double counting and without straight-line fallback.
 * Returns null if ANY required segment is missing valid distance.
 */
export function sumSegmentDistancesStrictly(segments: RouteSegmentResult[]): {
  isComplete: boolean;
  totalDistanceMeters: number | null;
  transitDistanceMeters: number | null;
  walkingDistanceMeters: number | null;
  durationSecondsInfoOnly: number | null;
} {
  if (segments.length === 0) {
    return {
      isComplete: false,
      totalDistanceMeters: null,
      transitDistanceMeters: null,
      walkingDistanceMeters: null,
      durationSecondsInfoOnly: null,
    };
  }

  let total = 0;
  let transit = 0;
  let walking = 0;
  let duration = 0;
  let hasDuration = false;

  for (const seg of segments) {
    if (seg.status !== 'COMPLETED' || seg.distanceMeters === null || !Number.isFinite(seg.distanceMeters)) {
      return {
        isComplete: false,
        totalDistanceMeters: null,
        transitDistanceMeters: null,
        walkingDistanceMeters: null,
        durationSecondsInfoOnly: null,
      };
    }
    total += seg.distanceMeters;
    transit += seg.transitDistanceMeters ?? 0;
    walking += seg.walkingAccessMeters ?? 0;
    if (seg.durationSeconds !== null && Number.isFinite(seg.durationSeconds)) {
      duration += seg.durationSeconds;
      hasDuration = true;
    }
  }

  return {
    isComplete: true,
    totalDistanceMeters: Math.round(total),
    transitDistanceMeters: Math.round(transit),
    walkingDistanceMeters: Math.round(walking),
    durationSecondsInfoOnly: hasDuration ? Math.round(duration) : null,
  };
}

export function describeModeDecisionLabel(cat: ModeDecisionCategory): string {
  switch (cat) {
    case 'EXPLICIT':
      return 'Eksplisit';
    case 'INFERRED':
      return 'Inferensi';
    case 'AMBIGUOUS':
      return 'Ambigu';
    case 'UNRESOLVED':
      return 'Belum Teridentifikasi';
  }
}
