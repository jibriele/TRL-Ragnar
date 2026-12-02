import {useEffect} from 'react';
import {AlertTriangle, ArrowRight, X} from 'lucide-react';
import type {ApprovedEmissionFactor, ModeSegmentRole} from '../domain/types';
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
          serviceCategory,
          segmentRole: role,
          granularRole,
          originLabel: seg.originLabel,
          originPlaceId: seg.originPlaceId || null,
          destinationLabel: seg.destinationLabel,
          destinationPlaceId: seg.destinationPlaceId || null,
          distanceMeters: seg.distanceMeters,
          serviceVerificationStatus: seg.serviceVerificationStatus,
          transferVerificationStatus: seg.transferVerificationStatus,
          transferHubName: seg.transferHubName,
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
          agencyLabel: null,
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
          serviceVerificationStatus: ps.requiresServiceVerification
            ? ('SERVICE_UNVERIFIED' as const)
            : ('NOT_APPLICABLE' as const),
          transferVerificationStatus: 'NOT_APPLICABLE' as const,
          transferHubName: null,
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
    if (result.status === 'OUTLIER_JARAK') return 'OUTLIER_JARAK (Anomali geodesik)';
    if (result.status === 'BERHASIL_DENGAN_PROKSI') return 'TERVERIFIKASI_DENGAN_PROKSI';
    if (result.status === 'SIMULASI_BUKAN_HASIL_VALID') return 'SIMULASI_DRY_RUN (Belum verifikasi live)';
    if (result.distanceValidation && !result.distanceValidation.chainValid) return 'RANTAI_TIDAK_KONTINU';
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

          {/* Outlier / Chain Issue Alert */}
          {distVal && (distVal.isOutlier || !distVal.chainValid) && (
            <div className="flex items-start gap-2.5 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-rose-950">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-700" />
              <div className="space-y-1">
                {distVal.outlierReason && <div>{distVal.outlierReason}</div>}
                {distVal.chainIssue && <div>{distVal.chainIssue}</div>}
              </div>
            </div>
          )}

          {/* Key Output Summary Grid (includes fields #13, #14, #15) */}
          <div className="grid grid-cols-2 gap-4 border-b border-slate-100 pb-4 sm:grid-cols-4">
            <div className="min-w-0">
              <div className="text-slate-500">Status Perhitungan &amp; Antrean</div>
              <div className="mt-0.5 break-all font-mono text-[11px] font-semibold leading-snug text-slate-900">
                {status}
              </div>
              <div className="mt-0.5 font-mono text-[10px] font-medium text-[#1E3A8A]">
                Antrean: {queueStatus}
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
              <div className="text-slate-500">Sumber &amp; Layer</div>
              <div className="mt-0.5 font-mono text-slate-800">{String(outputFields.Sumber_Hasil)}</div>
              {result?.cacheLayerHit && (
                <div className="font-mono text-[10px] text-slate-500">{result.cacheLayerHit}</div>
              )}
            </div>
          </div>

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
                          <div className="text-[10px] text-slate-500">{seg.serviceCategory}</div>
                          {seg.agencyLabel && (
                            <div className="text-[10px] text-slate-500">Operator: {seg.agencyLabel}</div>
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
                          {(seg.originPlaceId || seg.destinationPlaceId) && (
                            <div className="font-mono text-[10px] text-slate-400">
                              {seg.originPlaceId || '—'} → {seg.destinationPlaceId || '—'}
                            </div>
                          )}
                        </td>
                        <td className="px-3 py-2 text-right font-mono font-medium tabular-nums text-slate-900">
                          {seg.distanceMeters !== null
                            ? (seg.distanceMeters / 1000).toFixed(2)
                            : '—'}
                        </td>
                        <td className="px-3 py-2 text-slate-600">
                          <div
                            className={
                              seg.serviceVerificationStatus === 'SERVICE_UNVERIFIED'
                                ? 'font-medium text-amber-800'
                                : undefined
                            }
                          >
                            {formatServiceVerificationLabel(seg.serviceVerificationStatus)}
                          </div>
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

          {/* 5. Validation Notes & Fingerprint */}
          <div className="rounded-lg bg-slate-50 p-3.5 text-[11px] text-slate-600">
            <div className="font-mono text-slate-500">
              Route Fingerprint: {row.routeFingerprint}
              {result?.calculatedAt ? ` · Dihitung: ${result.calculatedAt}` : ''}
              {result?.expiresAt ? ` · Berlaku Cache s.d.: ${result.expiresAt.slice(0, 10)}` : ''}
            </div>
            {String(outputFields.Catatan_Validasi) && (
              <p className="mt-1.5 leading-relaxed text-slate-700">
                {String(outputFields.Catatan_Validasi)}
              </p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
