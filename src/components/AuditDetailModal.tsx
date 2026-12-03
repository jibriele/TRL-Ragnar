import {useEffect} from 'react';
import {AlertTriangle, ArrowRight, X} from 'lucide-react';
import type {
  ApprovedEmissionFactor,
  ModeSegmentRole,
  RouteJobRecord,
  WorkspaceCheckpoint,
} from '../domain/types';
import type {MappedRespondentOutput} from '../exporters/masterExporter';
import {
  formatConfidenceLabel,
  formatGranularRoleLabel,
  formatMainModeCategoryLabel,
  formatSegmentRoleLabel,
  formatServiceVerificationLabel,
  formatTransferVerificationLabel,
  formatTravelPatternLabel,
  getServiceCategoryForMode,
  hydrateModePlanIfLegacy,
} from '../intelligence/modeParser';
import {describeModeDecisionLabel} from '../routing/routePolicy';

interface AuditDetailModalProps {
  item: MappedRespondentOutput | null;
  job?: RouteJobRecord | null;
  checkpoint?: WorkspaceCheckpoint | null;
  approvedEmissionFactors?: Record<string, ApprovedEmissionFactor>;
  onClose: () => void;
}

function segmentRoleToneClass(role?: ModeSegmentRole | null): string {
  switch (role) {
    case 'ACCESS_FEEDER':
      return 'border-amber-200 bg-amber-50/70 text-amber-900';
    case 'MAIN_MODE':
      return 'border-blue-200 bg-blue-50/80 text-[#1E3A8A]';
    case 'TRANSFER_MODE':
      return 'border-teal-200 bg-teal-50/70 text-teal-900';
    case 'EGRESS_MODE':
      return 'border-slate-200 bg-slate-100/80 text-slate-800';
    default:
      return 'border-rose-200 bg-rose-50/70 text-rose-900';
  }
}

export function AuditDetailModal({
  item,
  job,
  checkpoint,
  approvedEmissionFactors,
  onClose,
}: AuditDetailModalProps) {
  useEffect(() => {
    if (!item) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [item, onClose]);

  if (!item) return null;

  const {row, result, status, queueStatus, outputFields} = item;
  const modePlan = hydrateModePlanIfLegacy(row.modePlan);
  const audit = result?.selectionAudit;
  const distVal = result?.distanceValidation;

  const hasExecutedSegments = Boolean(result && result.segments.length > 0);
  const displaySegments = hasExecutedSegments
    ? result!.segments.map((seg) => {
        const planSeg = modePlan.segments.find((ps) => ps.segmentIndex === seg.segmentIndex);
        const role = seg.segmentRole ?? planSeg?.segmentRole ?? null;
        const granularRole = seg.granularRole ?? planSeg?.granularRole ?? null;
        const serviceCategory =
          seg.serviceCategory ??
          planSeg?.serviceCategory ??
          getServiceCategoryForMode(seg.canonicalModeId);
        const factor = approvedEmissionFactors?.[seg.canonicalModeId];
        const validFactor =
          factor && factor.sourceCitation?.trim() && factor.unit?.trim()
            ? factor.factorKgCo2ePerPkm
            : null;
        return {
          segmentIndex: seg.segmentIndex,
          modeLabel: seg.serviceNameObserved || planSeg?.canonicalLabel || seg.rawModeText,
          agencyLabel: seg.agencyNameObserved,
          lineNameObserved: seg.lineNameObserved,
          vehicleTypeObserved: seg.vehicleTypeObserved ?? null,
          departureStopObserved: seg.departureStopObserved ?? null,
          arrivalStopObserved: seg.arrivalStopObserved ?? null,
          serviceCategory,
          segmentRole: role,
          granularRole,
          originLabel: seg.originLabel,
          originPlaceId: seg.originPlaceId || null,
          destinationLabel: seg.destinationLabel,
          destinationPlaceId: seg.destinationPlaceId || null,
          distanceMeters: seg.distanceMeters,
          durationSeconds: seg.durationSeconds,
          serviceVerificationStatus: seg.serviceVerificationStatus,
          serviceVerificationTier: seg.serviceVerificationTier ?? null,
          serviceVerificationReason: seg.serviceVerificationReason ?? null,
          serviceVerificationEvidence: seg.serviceVerificationEvidence ?? [],
          serviceMissingEvidence: seg.serviceMissingEvidence ?? [],
          verificationMethod: seg.verificationMethod ?? null,
          evidenceSource: seg.evidenceSource ?? null,
          lineId: seg.lineId ?? null,
          stationIds: seg.stationIds ?? null,
          modeEvidence: seg.modeEvidence ?? (seg.isInferredAccess ? 'INFERRED_LAST_MILE' : 'REPORTED'),
          isInferredAccess: Boolean(seg.isInferredAccess),
          lastMileDetails: seg.lastMileDetails ?? null,
          unverifiedCandidateEvidence: seg.unverifiedCandidateEvidence ?? [],
          transferVerificationStatus: seg.transferVerificationStatus,
          hubVerificationTier: seg.hubVerificationTier ?? null,
          hubCoordinateSource: seg.hubCoordinateSource ?? null,
          transferHubName: seg.transferHubName,
          cacheHitSource: seg.cacheHitSource ?? null,
          emissionFactor: seg.emissionFactorKgCo2ePerPkm ?? validFactor,
          status: seg.status,
          errorMessage: seg.errorMessage,
        };
      })
    : modePlan.segments.map((ps) => {
        const factor = approvedEmissionFactors?.[ps.canonicalModeId];
        const validFactor =
          factor && factor.sourceCitation?.trim() && factor.unit?.trim()
            ? factor.factorKgCo2ePerPkm
            : null;
        return {
          segmentIndex: ps.segmentIndex,
          modeLabel: ps.canonicalLabel,
          agencyLabel: null as string | null,
          lineNameObserved: null as string | null,
          vehicleTypeObserved: null as string | null,
          departureStopObserved: null as string | null,
          arrivalStopObserved: null as string | null,
          serviceCategory: ps.serviceCategory,
          segmentRole: ps.segmentRole,
          granularRole: ps.granularRole ?? null,
          originLabel:
            ps.segmentIndex === 1
              ? row.geoResolution.normalizedQuery || row.geoResolution.originRawCombined || 'Titik asal responden'
              : 'Menunggu simpul transfer',
          originPlaceId: null,
          destinationLabel:
            ps.segmentIndex === modePlan.segments.length
              ? 'Universitas Trisakti Kampus A'
              : 'Simpul stasiun / halte akses',
          destinationPlaceId: null,
          distanceMeters: null,
          durationSeconds: null as number | null,
          serviceVerificationStatus: ps.requiresServiceVerification
            ? ('SERVICE_UNVERIFIED' as const)
            : ('NOT_APPLICABLE' as const),
          serviceVerificationTier: null,
          serviceVerificationReason: null as string | null,
          serviceVerificationEvidence: [] as string[],
          serviceMissingEvidence: [] as string[],
          verificationMethod: null as string | null,
          evidenceSource: null as string | null,
          lineId: null as string | null,
          stationIds: null as string[] | null,
          modeEvidence: 'REPORTED' as const,
          isInferredAccess: false,
          lastMileDetails: null as import('../domain/types').LastMileReconstructionDetails | null,
          unverifiedCandidateEvidence: [] as NonNullable<
            import('../domain/types').RouteSegmentResult['unverifiedCandidateEvidence']
          >,
          transferVerificationStatus: 'NOT_APPLICABLE' as const,
          hubVerificationTier: null,
          hubCoordinateSource: null as string | null,
          transferHubName: null,
          cacheHitSource: null,
          emissionFactor: validFactor,
          status: 'BELUM_DIHITUNG' as const,
          errorMessage: null,
        };
      });

  const verificationSummary = (() => {
    if (!result) {
      return row.geoResolution.isBlockedPlaceholder || row.geoResolution.precisionClass === 'UNRESOLVED'
        ? 'TIDAK_LAYAK_API (Asal kosong/tidak spesifik)'
        : modePlan.decisionCategory === 'AMBIGUOUS'
          ? 'PERLU_REVIEW (Moda ambigu/konflik)'
          : 'SIAP_EKSEKUSI_API (Belum dihitung)';
    }
    if (result.status === 'TRANSFER_BELUM_TERVERIFIKASI') return 'TRANSFER_BELUM_TERVERIFIKASI';
    if (result.status === 'SERVICE_UNVERIFIED') return 'SERVICE_UNVERIFIED';
    if (result.status === 'OUTLIER_JARAK') return 'OUTLIER_JARAK (Anomali integritas rute)';
    if (result.status === 'PARTIAL_RESULT') return 'HASIL_PARSIAL (Segmen tersimpan sebagian)';
    if (result.status === 'BERHASIL_DENGAN_PROKSI' && result.distanceValidation?.hasAnomalyWarning) {
      return 'TERVERIFIKASI_DENGAN_PROKSI (WARNING_ANOMALY diagnostik)';
    }
    if (result.status === 'BERHASIL_DENGAN_PROKSI') return 'TERVERIFIKASI_DENGAN_PROKSI';
    if (result.status === 'SIMULASI_BUKAN_HASIL_VALID') return 'SIMULASI_DRY_RUN (Belum verifikasi live)';
    if (result.distanceValidation && !result.distanceValidation.chainValid) return 'RANTAI_TIDAK_KONTINU';
    if (result.distanceValidation?.hasAnomalyWarning) {
      return 'TERVERIFIKASI (WARNING_ANOMALY diagnostik)';
    }
    return 'TERVERIFIKASI_LAYANAN_DAN_TRANSFER';
  })();

  const departureHubDisplay =
    String(outputFields.Stasiun_Halte_Keberangkatan || '') ||
    (modePlan.public_transport_chain && modePlan.public_transport_chain.length > 0
      ? 'Ditentukan otomatis saat eksekusi rute'
      : '— (Non-transit)');
  const arrivalHubDisplay =
    String(outputFields.Stasiun_Halte_Kedatangan || '') ||
    (modePlan.public_transport_chain && modePlan.public_transport_chain.length > 0
      ? 'Ditentukan otomatis saat eksekusi rute'
      : '— (Non-transit)');

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Detail Audit ${row.respondentId}`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[90vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-6 py-4">
          <div>
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="font-display text-base font-bold text-slate-900">
                Audit Keputusan Rute — {row.respondentId}
              </h2>
              <span className="font-mono text-xs text-slate-500">
                {row.routeGroupId} · Baris #{row.sourceRowNumber}
              </span>
            </div>
            <p className="mt-1 text-xs text-slate-600">{String(outputFields.Alasan_Keputusan)}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup modal audit"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Scrollable Body */}
        <div className="space-y-5 overflow-y-auto px-6 py-5 text-xs">
          {/* Dry-Run Watermark Alert */}
          {status === 'SIMULASI_BUKAN_HASIL_VALID' && (
            <div className="flex items-start gap-2.5 rounded-lg border border-indigo-200 bg-indigo-50 px-3.5 py-2.5 text-indigo-950">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-indigo-700" />
              <div>
                <strong>SIMULASI DRY-RUN (BUKAN HASIL VALID GOOGLE MAPS):</strong> Tidak ada
                permintaan yang dikirim ke Google Maps Platform. Kolom jarak resmi dikosongkan dan
                tidak disimpan ke cache valid.
                {result?.simulatedPreviewMeters ? (
                  <span className="ml-1 font-mono">
                    [Pratinjau simulasi non-resmi: {(result.simulatedPreviewMeters / 1000).toFixed(2)} km]
                  </span>
                ) : null}
              </div>
            </div>
          )}

          {/* Structural Outlier / Chain Issue Alert */}
          {distVal && (distVal.isOutlier || !distVal.chainValid) && (
            <div className="flex items-start gap-2.5 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-rose-950">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-700" />
              <div className="space-y-1">
                {distVal.outlierReason && <div>{distVal.outlierReason}</div>}
                {distVal.chainIssue && <div>{distVal.chainIssue}</div>}
              </div>
            </div>
          )}

          {/* Diagnostic Geodesic Detour Warning (route remains COMPLETED_VALID / PROKSI) */}
          {distVal && !distVal.isOutlier && distVal.hasAnomalyWarning && (
            <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-amber-950">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
              <div className="space-y-0.5">
                <div className="font-semibold">
                  WARNING_ANOMALY — Indikator Geodesik Diagnostik (Hasil Tetap Valid)
                </div>
                <div>{distVal.anomalyWarningReason}</div>
              </div>
            </div>
          )}

          {/* Key Output Summary Grid (includes job/batch state, cache hit source, distance) */}
          <div className="grid grid-cols-2 gap-4 border-b border-slate-100 pb-4 sm:grid-cols-4">
            <div className="min-w-0">
              <div className="text-slate-500">Status Perhitungan &amp; Antrean</div>
              <div className="mt-0.5 break-all font-mono text-[11px] font-semibold leading-snug text-slate-900">
                {status}
              </div>
              <div className="mt-0.5 font-mono text-[10px] font-medium text-[#1E3A8A]">
                Antrean: {queueStatus}
              </div>
              <div className="mt-0.5 font-mono text-[10px] text-slate-500">
                Job: {job?.status || '—'} ({job?.checkpointStage || '—'}) · Batch:{' '}
                {checkpoint?.batchState || 'IDLE'}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Total Jarak Resmi</div>
              <div className="mt-0.5 font-mono font-semibold text-slate-900 tabular-nums">
                {outputFields.Jarak_Total_km !== ''
                  ? `${Number(outputFields.Jarak_Total_km).toFixed(2)} km (${outputFields.Jarak_Total_m} m)`
                  : 'Kosong (tanpa jarak palsu)'}
              </div>
              <div className="font-mono text-[10px] text-slate-400">
                Verifikasi: {verificationSummary}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Pembanding Geodesik</div>
              <div className="mt-0.5 font-mono text-slate-800 tabular-nums">
                {distVal?.straightLineMeters
                  ? `${(distVal.straightLineMeters / 1000).toFixed(2)} km${
                      distVal.detourRatio ? ` (${distVal.detourRatio.toFixed(2)}x)` : ''
                    }`
                  : '—'}
              </div>
              <div className="text-[10px] text-slate-400">Diagnostik saja (bukan jarak tempuh)</div>
            </div>
            <div>
              <div className="text-slate-500">Sumber &amp; Layer Cache</div>
              <div className="mt-0.5 font-mono text-slate-800">{String(outputFields.Sumber_Hasil)}</div>
              {result?.cacheLayerHit && (
                <div className="font-mono text-[10px] text-slate-500">{result.cacheLayerHit}</div>
              )}
            </div>
          </div>

          {/* Observed vs Inferred Distance Separation & Destination Station Selection */}
          {(result?.observedModeDistanceMeters !== undefined ||
            result?.hasInferredLastMile ||
            result?.destinationStationSelectionReason) && (
            <div className="space-y-2 rounded-lg border border-slate-200 bg-slate-50/70 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-display text-xs font-semibold text-slate-900">
                  Pemisahan Jarak Moda Dilaporkan vs Akses Last-Mile &amp; Rekonstruksi Jaringan
                </div>
                <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                  <span className="rounded border border-slate-300 bg-white px-2 py-0.5 text-slate-700">
                    Transfer: {result?.transferCount ?? Math.max(0, displaySegments.length - 1)}x
                  </span>
                  {result?.isProxyEstimate && (
                    <span className="rounded border border-amber-300 bg-amber-50 px-2 py-0.5 font-semibold text-amber-900">
                      PROXY_ESTIMATE
                    </span>
                  )}
                  {result?.hasInferredLastMile && (
                    <span className="rounded border border-indigo-300 bg-indigo-50 px-2 py-0.5 font-semibold text-indigo-900">
                      INFERRED_LAST_MILE
                    </span>
                  )}
                </div>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <div className="rounded border border-slate-200 bg-white px-3 py-2">
                  <div className="text-[10px] text-slate-500">Observed Mode Distance (Dilaporkan)</div>
                  <div className="font-mono text-xs font-semibold text-slate-900 tabular-nums">
                    {outputFields.Observed_Mode_Distance_km !== ''
                      ? `${Number(outputFields.Observed_Mode_Distance_km).toFixed(2)} km`
                      : '—'}
                  </div>
                </div>
                <div className="rounded border border-slate-200 bg-white px-3 py-2">
                  <div className="text-[10px] text-slate-500">Inferred Last-Mile Access</div>
                  <div className="font-mono text-xs font-semibold text-indigo-900 tabular-nums">
                    {outputFields.Inferred_Access_Distance_km !== ''
                      ? `${Number(outputFields.Inferred_Access_Distance_km).toFixed(2)} km`
                      : '0.00 km'}
                  </div>
                </div>
                <div className="rounded border border-slate-200 bg-white px-3 py-2">
                  <div className="text-[10px] text-slate-500">Total Estimated Full Route</div>
                  <div className="font-mono text-xs font-semibold text-emerald-800 tabular-nums">
                    {outputFields.Estimated_Full_Route_Distance_km !== ''
                      ? `${Number(outputFields.Estimated_Full_Route_Distance_km).toFixed(2)} km`
                      : '—'}
                  </div>
                </div>
              </div>
              {result?.destinationStationSelectionReason && (
                <p className="text-[11px] leading-relaxed text-slate-700">
                  <strong className="text-slate-900">Alasan Pemilihan Stasiun Tujuan KRL:</strong>{' '}
                  {result.destinationStationSelectionReason}
                </p>
              )}
            </div>
          )}

          {/* 1. Full Mode Classification & Role Separation Panel */}
          <section className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/40 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-display text-xs font-bold text-slate-900">
                Klasifikasi &amp; Peran Moda Transportasi (Perjalanan Pergi)
              </h3>
              <span className="text-[11px] font-medium text-slate-600">
                {formatTravelPatternLabel(modePlan.travel_pattern)} · Keyakinan:{' '}
                <strong className="text-slate-900">
                  {formatConfidenceLabel(modePlan.mode_classification_confidence)}
                </strong>{' '}
                ({describeModeDecisionLabel(modePlan.decisionCategory)})
              </span>
            </div>

            {/* Visual ordered chain showing each segment with its role */}
            {modePlan.segments.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 border-y border-slate-200/80 py-2.5">
                {modePlan.segments.map((seg, idx) => (
                  <div key={seg.segmentIndex} className="flex items-center gap-2">
                    <div
                      className={`rounded-md border px-2.5 py-1.5 ${segmentRoleToneClass(seg.segmentRole)}`}
                    >
                      <div className="text-[10px] font-semibold tracking-wide uppercase opacity-80">
                        Segmen {seg.segmentIndex} · {formatGranularRoleLabel(seg.granularRole)}
                      </div>
                      <div className="text-xs font-bold">{seg.canonicalLabel}</div>
                    </div>
                    {idx < modePlan.segments.length - 1 && (
                      <ArrowRight className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* Complete classification fields (#1..#8) */}
            <dl className="grid grid-cols-1 gap-x-6 gap-y-2.5 sm:grid-cols-2">
              <div>
                <dt className="text-[11px] font-medium text-slate-500">Moda Mentah Responden</dt>
                <dd className="mt-0.5 text-slate-900">
                  {modePlan.raw_mode_response || modePlan.modeRaw || '—'}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-slate-500">
                  Rangkaian Moda Dinormalisasi
                </dt>
                <dd className="mt-0.5 text-slate-900">
                  {modePlan.normalized_mode_chain.length > 0
                    ? modePlan.normalized_mode_chain.join(' → ')
                    : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-slate-500">
                  Feeder / Access Mode (Pribadi &amp; Umum)
                </dt>
                <dd className="mt-0.5 font-medium text-slate-900">
                  {modePlan.private_feeder_mode && (
                    <div>Pribadi (Private Feeder): {modePlan.private_feeder_mode}</div>
                  )}
                  {modePlan.public_transport_feeder_mode && (
                    <div>Angkutan Umum (Public Feeder): {modePlan.public_transport_feeder_mode}</div>
                  )}
                  {!modePlan.private_feeder_mode && !modePlan.public_transport_feeder_mode && (
                    <span className="font-normal text-slate-400">
                      {modePlan.access_mode || 'Tidak ada'}
                    </span>
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-slate-500">
                  Moda Utama &amp; Kelompok Kategori
                </dt>
                <dd className="mt-0.5 font-bold text-[#1E3A8A]">
                  {modePlan.main_mode || (
                    <span className="font-medium text-rose-700">Perlu Review (Belum Ditetapkan)</span>
                  )}
                  <div className="mt-0.5 text-[11px] font-semibold text-slate-700">
                    {modePlan.mainModeGroupLabel || formatMainModeCategoryLabel(modePlan.main_mode_category)}
                  </div>
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-slate-500">
                  Moda Transfer / Lanjutan
                </dt>
                <dd className="mt-0.5 font-medium text-slate-900">
                  {modePlan.public_transport_transfer_mode || modePlan.transfer_mode || (
                    <span className="font-normal text-slate-400">Tidak ada</span>
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-slate-500">Moda Akhir (Egress)</dt>
                <dd className="mt-0.5 font-medium text-slate-900">
                  {modePlan.private_egress_mode || modePlan.egress_mode || (
                    <span className="font-normal text-slate-400">Tidak ada</span>
                  )}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-slate-500">
                  Rangkaian Angkutan Umum (Public Transport Chain)
                </dt>
                <dd className="mt-0.5 font-medium text-slate-900">
                  {modePlan.public_transport_chain && modePlan.public_transport_chain.length > 0
                    ? modePlan.public_transport_chain.join(' → ')
                    : '—'}
                </dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-slate-500">Pola &amp; Keyakinan</dt>
                <dd className="mt-0.5 font-medium text-slate-900">
                  {formatTravelPatternLabel(modePlan.travel_pattern)} ·{' '}
                  {formatConfidenceLabel(modePlan.mode_classification_confidence)}
                </dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="text-[11px] font-medium text-slate-500">Alasan Keputusan Klasifikasi</dt>
                <dd className="mt-0.5 leading-relaxed text-slate-800">
                  {modePlan.classification_reason}
                </dd>
              </div>
            </dl>

            {modePlan.unselectedPipeAlternatives.length > 0 && (
              <p className="rounded-md border border-slate-200 bg-white px-3 py-2 text-slate-700">
                <strong>Alternatif pemisah &ldquo;|&rdquo; yang tidak dipilih:</strong>{' '}
                {modePlan.unselectedPipeAlternatives.join(', ')}. {modePlan.pipePolicyNote}
              </p>
            )}
            {modePlan.returnColumnIgnored && (
              <p className="text-slate-500">
                Kolom perjalanan pulang ({row.modeReturnIgnoredRaw}) diabaikan dari perhitungan rute pergi.
              </p>
            )}
          </section>

          {/* 2. Geographic Resolution */}
          <section className="space-y-1.5 rounded-lg border border-slate-200 p-4">
            <h3 className="font-display text-xs font-semibold text-slate-900">
              Resolusi Geografis &amp; Presisi Asal
            </h3>
            <dl className="grid grid-cols-1 gap-x-6 gap-y-1.5 text-slate-600 sm:grid-cols-2">
              <div>
                <dt className="inline text-slate-400">Asal Mentah: </dt>
                <dd className="inline text-slate-800">
                  {row.geoResolution.originRawCombined || '—'}
                </dd>
              </div>
              <div>
                <dt className="inline text-slate-400">Presisi: </dt>
                <dd className="inline font-mono font-medium text-slate-900">
                  {row.geoResolution.precisionClass}
                </dd>
              </div>
              <div className="sm:col-span-2">
                <dt className="inline text-slate-400">Titik Terpakai: </dt>
                <dd className="inline text-slate-800">
                  {String(outputFields.Titik_Asal_Terpakai) || 'Tidak dikirim ke API'}
                </dd>
              </div>
              <div>
                <dt className="inline text-slate-400">Stasiun / Halte Keberangkatan: </dt>
                <dd className="inline font-medium text-slate-900">{departureHubDisplay}</dd>
              </div>
              <div>
                <dt className="inline text-slate-400">Stasiun / Halte Kedatangan: </dt>
                <dd className="inline font-medium text-slate-900">{arrivalHubDisplay}</dd>
              </div>
              {result?.resolvedOrigin && (
                <>
                  <div>
                    <dt className="inline text-slate-400">Origin Place ID: </dt>
                    <dd className="inline font-mono text-[11px] text-slate-800">
                      {result.resolvedOrigin.placeId}
                    </dd>
                  </div>
                  <div>
                    <dt className="inline text-slate-400">Koordinat: </dt>
                    <dd className="inline font-mono text-[11px] text-slate-700">
                      {result.resolvedOrigin.lat.toFixed(5)}, {result.resolvedOrigin.lng.toFixed(5)}
                    </dd>
                  </div>
                </>
              )}
            </dl>
            {row.geoResolution.proxyMethodNote && (
              <p className="pt-1 text-amber-800">{row.geoResolution.proxyMethodNote}</p>
            )}
            {row.geoResolution.homonymWarning && (
              <p className="pt-1 text-rose-700">{row.geoResolution.homonymWarning}</p>
            )}
            {row.geoResolution.blockReason && (
              <p className="pt-1 text-rose-700">{row.geoResolution.blockReason}</p>
            )}
          </section>

          {/* 3. Segment Breakdown (always shown when segments exist, with separate distances & roles) */}
          {displaySegments.length > 0 && (
            <section className="space-y-2">
              <div className="flex items-center justify-between">
                <h3 className="font-display text-xs font-semibold text-slate-900">
                  Rincian Segmen Perjalanan ({displaySegments.length} segmen — jarak &amp; emisi
                  dipisahkan per moda)
                </h3>
                {!hasExecutedSegments && (
                  <span className="text-[11px] text-slate-500">Rencana segmen (belum dihitung)</span>
                )}
              </div>
              <div className="overflow-x-auto rounded-lg border border-slate-200">
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                      <th className="px-3 py-2 font-semibold">#</th>
                      <th className="px-3 py-2 font-semibold">Moda &amp; Kategori Layanan</th>
                      <th className="px-3 py-2 font-semibold">Peran Moda</th>
                      <th className="px-3 py-2 font-semibold">Asal → Tujuan Segmen</th>
                      <th className="px-3 py-2 text-right font-semibold">Jarak (km)</th>
                      <th className="px-3 py-2 font-semibold">Verifikasi Layanan &amp; Transfer</th>
                      <th className="px-3 py-2 text-right font-semibold">Faktor Emisi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {displaySegments.map((seg) => (
                      <tr key={seg.segmentIndex}>
                        <td className="px-3 py-2 font-mono text-slate-700">{seg.segmentIndex}</td>
                        <td className="px-3 py-2">
                          <div className="font-semibold text-slate-900">{seg.modeLabel}</div>
                          <div className="mt-0.5 flex flex-wrap gap-1">
                            <span className="font-mono text-[10px] text-slate-500">{seg.serviceCategory}</span>
                            {seg.modeEvidence === 'INFERRED_LAST_MILE' && (
                              <span className="rounded border border-indigo-200 bg-indigo-50 px-1.5 py-0.2 font-mono text-[9px] font-semibold text-indigo-800">
                                INFERRED_LAST_MILE
                              </span>
                            )}
                            {seg.modeEvidence === 'INFERRED_TRANSFER' && (
                              <span className="rounded border border-teal-200 bg-teal-50 px-1.5 py-0.2 font-mono text-[9px] font-semibold text-teal-800">
                                TRANSFER_JARINGAN
                              </span>
                            )}
                          </div>
                          {seg.agencyLabel && (
                            <div className="text-[10px] text-slate-500">Operator: {seg.agencyLabel}</div>
                          )}
                          {seg.lineNameObserved && (
                            <div className="text-[10px] text-slate-500">Jalur: {seg.lineNameObserved}</div>
                          )}
                          {seg.lineId && (
                            <div className="font-mono text-[10px] text-slate-400">Line ID: {seg.lineId}</div>
                          )}
                          {seg.vehicleTypeObserved && (
                            <div className="font-mono text-[10px] text-slate-500">
                              Vehicle: {seg.vehicleTypeObserved}
                            </div>
                          )}
                          {seg.cacheHitSource && (
                            <div className="font-mono text-[10px] text-slate-400">
                              Sumber: {seg.cacheHitSource}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2 font-medium text-slate-800">
                          <div>{formatGranularRoleLabel(seg.granularRole)}</div>
                          <div className="text-[10px] font-normal text-slate-500">
                            {formatSegmentRoleLabel(seg.segmentRole)}
                          </div>
                        </td>
                        <td className="px-3 py-2 text-slate-700">
                          <div>
                            {seg.originLabel} → {seg.destinationLabel}
                          </div>
                          {(seg.departureStopObserved || seg.arrivalStopObserved) && (
                            <div className="text-[10px] text-slate-500">
                              Stops: {seg.departureStopObserved || '—'} → {seg.arrivalStopObserved || '—'}
                            </div>
                          )}
                          {(seg.originPlaceId || seg.destinationPlaceId) && (
                            <div className="font-mono text-[10px] text-slate-400">
                              {seg.originPlaceId || '—'} → {seg.destinationPlaceId || '—'}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-mono font-medium tabular-nums text-slate-900">
                          <div>
                            {seg.distanceMeters !== null
                              ? (seg.distanceMeters / 1000).toFixed(2)
                              : '—'}
                          </div>
                          {seg.durationSeconds !== null && (
                            <div className="text-[10px] font-normal text-slate-400">
                              ~{(seg.durationSeconds / 60).toFixed(1)} mnt
                            </div>
                          )}
                        </td>
                        <td className="space-y-1 px-3 py-2 text-slate-600">
                          <div
                            className={
                              seg.serviceVerificationStatus === 'SERVICE_UNVERIFIED'
                                ? 'font-medium text-amber-800'
                                : seg.serviceVerificationTier === 'NETWORK_TOPOLOGY_VERIFIED'
                                  ? 'font-medium text-teal-800'
                                  : undefined
                            }
                          >
                            {formatServiceVerificationLabel(seg.serviceVerificationStatus)}
                            {seg.serviceVerificationTier && seg.serviceVerificationTier !== 'NOT_APPLICABLE'
                              ? ` [${seg.serviceVerificationTier}]`
                              : ''}
                          </div>
                          {seg.verificationMethod && seg.verificationMethod !== 'NOT_APPLICABLE' && (
                            <div className="font-mono text-[10px] text-slate-500">
                              Metode: {seg.verificationMethod}
                              {seg.evidenceSource ? ` · ${seg.evidenceSource}` : ''}
                            </div>
                          )}
                          {seg.stationIds && seg.stationIds.length > 0 && (
                            <div className="font-mono text-[10px] text-slate-400">
                              Station IDs: {seg.stationIds.join(' → ')}
                            </div>
                          )}
                          {seg.serviceVerificationEvidence.length > 0 && (
                            <div className="text-[10px] text-emerald-700">
                              Bukti: {seg.serviceVerificationEvidence.join(', ')}
                            </div>
                          )}
                          {seg.serviceMissingEvidence.length > 0 && (
                            <div className="text-[10px] text-rose-700">
                              Bukti kurang: {seg.serviceMissingEvidence.join('; ')}
                            </div>
                          )}
                          {seg.serviceVerificationReason && (
                            <div className="text-[10px] text-slate-500">
                              {seg.serviceVerificationReason}
                            </div>
                          )}
                          {seg.lastMileDetails && (
                            <div className="rounded border border-indigo-200 bg-indigo-50/70 p-1.5 text-[10px] text-indigo-950">
                              <div className="font-semibold">
                                Rekonstruksi Last-Mile: {seg.lastMileDetails.selectedLastMileMode} (
                                {seg.lastMileDetails.distanceKm !== null
                                  ? `${seg.lastMileDetails.distanceKm.toFixed(2)} km`
                                  : '—'}
                                )
                              </div>
                              <div className="text-indigo-900/80">{seg.lastMileDetails.inferenceReason}</div>
                              {seg.lastMileDetails.alternatives.length > 0 && (
                                <div className="mt-1 text-slate-600">
                                  Alternatif:{' '}
                                  {seg.lastMileDetails.alternatives
                                    .map(
                                      (alt) =>
                                        `${alt.modeLabel}: ${alt.distanceMeters !== null ? `${(alt.distanceMeters / 1000).toFixed(2)} km` : alt.rejectionReason || 'tidak layak'}`
                                    )
                                    .join(' | ')}
                                </div>
                              )}
                            </div>
                          )}
                          {seg.transferVerificationStatus !== 'NOT_APPLICABLE' && (
                            <div
                              className={
                                seg.transferVerificationStatus === 'TRANSFER_BELUM_TERVERIFIKASI'
                                  ? 'font-semibold text-rose-700'
                                  : 'text-emerald-700'
                              }
                            >
                              {formatTransferVerificationLabel(seg.transferVerificationStatus)}
                              {seg.transferHubName ? ` (${seg.transferHubName})` : ''}
                              {seg.hubVerificationTier && seg.hubVerificationTier !== 'NOT_APPLICABLE'
                                ? ` [${seg.hubVerificationTier}]`
                                : ''}
                            </div>
                          )}
                          {seg.hubCoordinateSource && (
                            <div className="font-mono text-[10px] text-slate-400">
                              Hub Coord: {seg.hubCoordinateSource}
                            </div>
                          )}
                          {seg.unverifiedCandidateEvidence.length > 0 && (
                            <div className="rounded border border-rose-200 bg-rose-50/70 p-1.5 text-[10px] text-rose-900">
                              <div className="font-semibold">Kandidat ditolak (unverified):</div>
                              {seg.unverifiedCandidateEvidence.slice(0, 3).map((uc, idx) => (
                                <div key={idx}>
                                  • {uc.vehicleType || '—'} | {uc.agencyName || 'no-agency'} |{' '}
                                  {uc.lineName || 'no-line'} ({uc.departureStop || '—'} →{' '}
                                  {uc.arrivalStop || '—'})
                                  {uc.missingEvidence?.length ? ` — ${uc.missingEvidence.join('; ')}` : ''}
                                </div>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-mono text-[10px] text-slate-600 tabular-nums">
                          {seg.emissionFactor !== null
                            ? `${seg.emissionFactor} kgCO2e/pkm`
                            : 'Belum ditetapkan'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* 4. Candidate Evaluation Table */}
          {audit && audit.evaluatedCandidates.length > 0 && (
            <section className="space-y-2">
              <h3 className="font-display text-xs font-semibold text-slate-900">
                Evaluasi Kandidat Rute ({audit.candidatesInspectedCount} kandidat diperiksa —
                Respondent First, Distance Second)
              </h3>
              {audit.singleCandidateDisclaimer && (
                <p className="text-slate-600">{audit.singleCandidateDisclaimer}</p>
              )}
              <div className="overflow-x-auto rounded-lg border border-slate-200">
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                      <th className="px-3 py-2 font-semibold">Kandidat</th>
                      <th className="px-3 py-2 font-semibold">Patuh Moda</th>
                      <th className="px-3 py-2 text-right font-semibold">Jarak (km)</th>
                      <th className="px-3 py-2 text-right font-semibold">Jalan Kaki (m)</th>
                      <th className="px-3 py-2 text-right font-semibold">Durasi Info (mnt)</th>
                      <th className="px-3 py-2 font-semibold">Keputusan</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {audit.evaluatedCandidates.map((cand) => {
                      const isWinner = cand.candidateId === audit.selectedCandidateId;
                      return (
                        <tr
                          key={cand.candidateId}
                          className={isWinner ? 'bg-emerald-50/50' : undefined}
                        >
                          <td className="px-3 py-2 font-mono text-slate-900">
                            {cand.candidateId}
                          </td>
                          <td className="px-3 py-2">
                            {cand.compliant ? (
                              <span className="font-medium text-emerald-700">Ya</span>
                            ) : (
                              <span className="font-medium text-rose-700">Tidak</span>
                            )}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            {cand.totalDistanceMeters !== null
                              ? (cand.totalDistanceMeters / 1000).toFixed(2)
                              : '—'}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            {cand.walkingDistanceMeters ?? '—'}
                          </td>
                          <td className="px-3 py-2 text-right font-mono tabular-nums">
                            {cand.durationSeconds !== null
                              ? (cand.durationSeconds / 60).toFixed(1)
                              : '—'}
                          </td>
                          <td className="px-3 py-2 text-slate-700">
                            {isWinner
                              ? 'DIPILIH (Jarak jaringan terpendek di antara kandidat patuh)'
                              : cand.eliminationReason || 'Tidak dipilih (lebih panjang)'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* 4b. Candidate Station / Access Hub Evaluation Table (Multimodal Feeder + Trunk) */}
          {audit?.evaluatedHubCandidates && audit.evaluatedHubCandidates.length > 0 && (
            <section className="space-y-2">
              <h3 className="font-display text-xs font-semibold text-slate-900">
                Evaluasi Kandidat Stasiun / Halte Akses ({audit.evaluatedHubCandidates.length} simpul)
              </h3>
              <div className="overflow-x-auto rounded-lg border border-slate-200">
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                      <th className="px-3 py-2 font-semibold">Simpul / Stasiun</th>
                      <th className="px-3 py-2 font-semibold">Tier &amp; Sumber Koordinat</th>
                      <th className="px-3 py-2 text-right font-semibold">Feeder (km)</th>
                      <th className="px-3 py-2 text-right font-semibold">Trunk (km)</th>
                      <th className="px-3 py-2 text-right font-semibold">Total (km)</th>
                      <th className="px-3 py-2 font-semibold">Keputusan</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {audit.evaluatedHubCandidates.map((hc) => (
                      <tr key={hc.hubId} className={hc.selected ? 'bg-emerald-50/50' : undefined}>
                        <td className="px-3 py-2 font-medium text-slate-900">
                          <div>{hc.hubName}</div>
                          <div className="font-mono text-[10px] text-slate-400">
                            {hc.lat.toFixed(4)}, {hc.lng.toFixed(4)} · Geodesik{' '}
                            {(hc.geodesicFromOriginMeters / 1000).toFixed(2)} km
                          </div>
                        </td>
                        <td className="px-3 py-2 text-slate-600">
                          <div className="font-mono text-[10px]">{hc.hubVerificationTier}</div>
                          <div className="text-[10px] text-slate-400">{hc.coordinateSource}</div>
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">
                          {hc.feederDistanceMeters !== null
                            ? (hc.feederDistanceMeters / 1000).toFixed(2)
                            : '—'}
                        </td>
                        <td className="px-3 py-2 text-right font-mono tabular-nums">
                          {hc.trunkDistanceMeters !== null
                            ? (hc.trunkDistanceMeters / 1000).toFixed(2)
                            : '—'}
                        </td>
                        <td className="px-3 py-2 text-right font-mono font-semibold tabular-nums">
                          {hc.totalNetworkDistanceMeters !== null
                            ? (hc.totalNetworkDistanceMeters / 1000).toFixed(2)
                            : '—'}
                        </td>
                        <td className="px-3 py-2">
                          {hc.selected ? (
                            <span className="font-semibold text-emerald-700">
                              DIPILIH ({hc.serviceVerificationTier})
                            </span>
                          ) : (
                            <span className="text-slate-600">
                              {hc.rejectionReason || `Tidak dipilih (${hc.serviceVerificationTier})`}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}

          {/* 5. Validation Notes, Reprocess History & Fingerprint */}
          <div className="rounded-lg bg-slate-50 p-3.5 text-[11px] text-slate-600">
            <div className="font-mono text-slate-500">
              Route Fingerprint: {row.routeFingerprint}
              {result?.calculatedAt ? ` · Dihitung: ${result.calculatedAt}` : ''}
              {result?.expiresAt ? ` · Berlaku Cache s.d.: ${result.expiresAt.slice(0, 10)}` : ''}
            </div>
            {job?.lastErrorMessage && (
              <p className="mt-1.5 text-rose-700">
                Pesan Job Terakhir: {job.lastErrorMessage}
              </p>
            )}
            {String(outputFields.Catatan_Validasi) && (
              <p className="mt-1.5 leading-relaxed text-slate-700">
                {String(outputFields.Catatan_Validasi)}
              </p>
            )}
            {result?.reprocessHistory && result.reprocessHistory.length > 0 && (
              <div className="mt-2 border-t border-slate-200 pt-2">
                <div className="font-semibold text-slate-800">Riwayat Reprocess Transit:</div>
                <ul className="mt-1 space-y-0.5 text-[10px] text-slate-600">
                  {result.reprocessHistory.map((rh, idx) => (
                    <li key={idx}>
                      • [{rh.reprocessedAt}] {rh.action}: dari <code>{rh.previousStatus}</code> —{' '}
                      {rh.previousReason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
