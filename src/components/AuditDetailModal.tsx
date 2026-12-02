import {useEffect} from 'react';
import {AlertTriangle, X} from 'lucide-react';
import type {MappedRespondentOutput} from '../exporters/masterExporter';

interface AuditDetailModalProps {
  item: MappedRespondentOutput | null;
  onClose: () => void;
}

export function AuditDetailModal({item, onClose}: AuditDetailModalProps) {
  useEffect(() => {
    if (!item) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [item, onClose]);

  if (!item) return null;

  const {row, result, status, outputFields} = item;
  const audit = result?.selectionAudit;
  const distVal = result?.distanceValidation;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Detail Audit ${row.respondentId}`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
      onClick={onClose}
    >
      <div
        className="flex max-h-[88vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-6 py-4">
          <div>
            <div className="flex items-center gap-2.5">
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

          {/* Key Output Summary Grid */}
          <div className="grid grid-cols-2 gap-4 border-b border-slate-100 pb-4 sm:grid-cols-4">
            <div className="min-w-0">
              <div className="text-slate-500">Status Akhir</div>
              <div className="mt-0.5 break-all font-mono text-[11px] font-semibold leading-snug text-slate-900">
                {status}
              </div>
            </div>
            <div>
              <div className="text-slate-500">Jarak Resmi</div>
              <div className="mt-0.5 font-mono font-semibold text-slate-900 tabular-nums">
                {outputFields.Jarak_Total_km !== ''
                  ? `${Number(outputFields.Jarak_Total_km).toFixed(2)} km (${outputFields.Jarak_Total_m} m)`
                  : 'Kosong (tanpa jarak palsu)'}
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

          {/* 1. Geographic & Mode Intelligence */}
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5 rounded-lg border border-slate-200 p-4">
              <h3 className="font-display text-xs font-semibold text-slate-900">
                Resolusi Geografis &amp; Presisi Asal
              </h3>
              <dl className="space-y-1 text-slate-600">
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
                <div>
                  <dt className="inline text-slate-400">Titik Terpakai: </dt>
                  <dd className="inline text-slate-800">
                    {String(outputFields.Titik_Asal_Terpakai) || 'Tidak dikirim ke API'}
                  </dd>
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
                {row.geoResolution.proxyMethodNote && (
                  <p className="pt-1 text-amber-800">{row.geoResolution.proxyMethodNote}</p>
                )}
                {row.geoResolution.homonymWarning && (
                  <p className="pt-1 text-rose-700">{row.geoResolution.homonymWarning}</p>
                )}
                {row.geoResolution.blockReason && (
                  <p className="pt-1 text-rose-700">{row.geoResolution.blockReason}</p>
                )}
              </dl>
            </div>

            <div className="space-y-1.5 rounded-lg border border-slate-200 p-4">
              <h3 className="font-display text-xs font-semibold text-slate-900">
                Parser Moda (Khusus Perjalanan Pergi)
              </h3>
              <dl className="space-y-1 text-slate-600">
                <div>
                  <dt className="inline text-slate-400">Moda Mentah: </dt>
                  <dd className="inline text-slate-800">{row.modePlan.modeRaw || '—'}</dd>
                </div>
                <div>
                  <dt className="inline text-slate-400">Kategori / Confidence: </dt>
                  <dd className="inline font-mono font-medium text-slate-900">
                    {row.modePlan.decisionCategory} ({row.modePlan.confidence})
                  </dd>
                </div>
                <div>
                  <dt className="inline text-slate-400">Moda Terpakai: </dt>
                  <dd className="inline text-slate-800">
                    {String(outputFields.Moda_Terpakai) || '—'}
                  </dd>
                </div>
                {row.modePlan.unselectedPipeAlternatives.length > 0 && (
                  <p className="pt-1 text-slate-700">
                    <strong>Alternatif `|` tidak dipilih:</strong>{' '}
                    {row.modePlan.unselectedPipeAlternatives.join(', ')} (
                    {row.modePlan.pipePolicyNote})
                  </p>
                )}
                {row.modePlan.returnColumnIgnored && (
                  <p className="pt-1 text-slate-500">
                    Kolom pulang ({row.modeReturnIgnoredRaw}) diabaikan dari routing berangkat.
                  </p>
                )}
              </dl>
            </div>
          </div>

          {/* 2. Candidate Evaluation Table */}
          {audit && audit.evaluatedCandidates.length > 0 && (
            <div className="space-y-2">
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
            </div>
          )}

          {/* 3. Segment Breakdown */}
          {result && result.segments.length > 0 && (
            <div className="space-y-2">
              <h3 className="font-display text-xs font-semibold text-slate-900">
                Rincian Segmen Perjalanan ({result.segments.length} segmen)
              </h3>
              <div className="overflow-x-auto rounded-lg border border-slate-200">
                <table className="w-full border-collapse text-left text-[11px]">
                  <thead>
                    <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                      <th className="px-3 py-2 font-semibold">#</th>
                      <th className="px-3 py-2 font-semibold">Moda &amp; Layanan</th>
                      <th className="px-3 py-2 font-semibold">Rute Segmen</th>
                      <th className="px-3 py-2 text-right font-semibold">Jarak (km)</th>
                      <th className="px-3 py-2 font-semibold">Verifikasi Layanan / Transfer</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {result.segments.map((seg) => (
                      <tr key={seg.segmentIndex}>
                        <td className="px-3 py-2 font-mono">{seg.segmentIndex}</td>
                        <td className="px-3 py-2">
                          <div className="font-medium text-slate-900">
                            {seg.serviceNameObserved || seg.canonicalModeId}
                          </div>
                          {seg.agencyNameObserved && (
                            <div className="text-slate-500">{seg.agencyNameObserved}</div>
                          )}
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
                        <td className="px-3 py-2 text-right font-mono tabular-nums">
                          {seg.distanceMeters !== null
                            ? (seg.distanceMeters / 1000).toFixed(2)
                            : '—'}
                        </td>
                        <td className="px-3 py-2 text-slate-600">
                          <div>Layanan: {seg.serviceVerificationStatus}</div>
                          {seg.transferVerificationStatus !== 'NOT_APPLICABLE' && (
                            <div
                              className={
                                seg.transferVerificationStatus === 'TRANSFER_BELUM_TERVERIFIKASI'
                                  ? 'font-semibold text-rose-700'
                                  : 'text-emerald-700'
                              }
                            >
                              Transfer: {seg.transferVerificationStatus}
                              {seg.transferHubName ? ` (${seg.transferHubName})` : ''}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 4. Validation Notes & Fingerprint */}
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
