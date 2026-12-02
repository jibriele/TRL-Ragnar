import {useEffect, useState} from 'react';
import {AlertTriangle, CheckCircle2, FileSpreadsheet, ShieldCheck, X} from 'lucide-react';
import type {ConflictResolutionChoice} from '../domain/types';
import type {PortableImportPreview} from '../portable/portableCheckpointService';

interface PortableImportModalProps {
  preview: PortableImportPreview | null;
  onConfirm: (conflictResolutions: Record<string, ConflictResolutionChoice>) => void;
  onCancel: () => void;
}

export function PortableImportModal({
  preview,
  onConfirm,
  onCancel,
}: PortableImportModalProps) {
  const [resolutions, setResolutions] = useState<Record<string, ConflictResolutionChoice>>({});

  useEffect(() => {
    if (!preview) {
      setResolutions({});
      return;
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [preview, onCancel]);

  if (!preview) return null;

  const unresolvedConflictCount = preview.conflicts.filter((c) => !resolutions[c.respondentId]).length;
  const canConfirm = unresolvedConflictCount === 0;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Preview Import Paket Lanjutan"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/50 p-4"
      onClick={onCancel}
    >
      <div
        className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-start justify-between gap-4 border-b border-slate-200 px-6 py-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-blue-50 text-[#1E3A8A]">
              <FileSpreadsheet className="h-5 w-5" />
            </div>
            <div>
              <h2 className="font-display text-base font-bold text-slate-900">
                Preview Import Paket Lanjutan (.xlsx)
              </h2>
              <p className="mt-0.5 text-xs text-slate-600">
                {preview.fileName} · Dataset{' '}
                <span className="font-mono font-semibold text-slate-800">{preview.datasetId}</span>
                {preview.isSameDatasetAsActive
                  ? ' (Merge ke dataset aktif tanpa duplikasi)'
                  : ' (Dataset mandiri — tidak perlu upload master ulang)'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Tutup preview import"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="space-y-4 overflow-y-auto px-6 py-5 text-xs">
          {/* Integrity & Checksum Banner */}
          <div className="flex items-start gap-2.5 rounded-lg border border-emerald-200 bg-emerald-50/70 px-3.5 py-2.5 text-emerald-950">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-700" />
            <div className="space-y-0.5">
              <div className="font-semibold">
                Struktur 6-Sheet, Format Version ({preview.formatVersion}), dan Checksum Terverifikasi
              </div>
              <div className="text-[11px] text-emerald-900">
                Backup otomatis akan disimpan sebelum merge. API key tidak ikut diimpor dan tetap
                menggunakan secret backend lingkungan ini.
              </div>
            </div>
          </div>

          {/* Provider License Policy Notice */}
          <div className="flex items-start gap-2.5 rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-slate-700">
            <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#1E3A8A]" />
            <div>
              <span className="font-semibold text-slate-900">
                Kebijakan Lisensi ({preview.exportLicensePolicy}):{' '}
              </span>
              {preview.licenseDisclosure}
            </div>
          </div>

          {/* Deterministic Status Breakdown Grid */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <div className="rounded-lg border border-slate-200 p-3">
              <div className="text-[11px] text-slate-500">Total Responden</div>
              <div className="mt-0.5 font-display text-xl font-bold text-slate-900 tabular-nums">
                {preview.totalRespondents.toLocaleString('id-ID')}
              </div>
              <div className="text-[10px] text-slate-500">
                {preview.uniqueRouteGroupsTotal} grup rute unik
              </div>
            </div>
            <div className="rounded-lg border border-emerald-200 bg-emerald-50/40 p-3">
              <div className="text-[11px] text-emerald-800">Valid (Akan Dilewati)</div>
              <div className="mt-0.5 font-display text-xl font-bold text-emerald-700 tabular-nums">
                {preview.completedValidSkipped.toLocaleString('id-ID')}
              </div>
              <div className="text-[10px] text-emerald-700">0 API call · Dipertahankan</div>
            </div>
            <div className="rounded-lg border border-blue-200 bg-blue-50/40 p-3">
              <div className="text-[11px] text-[#1E3A8A]">Akan Diproses Lanjutan</div>
              <div className="mt-0.5 font-display text-xl font-bold text-[#1E3A8A] tabular-nums">
                {preview.totalAutoQueuedRespondents.toLocaleString('id-ID')}
              </div>
              <div className="text-[10px] text-slate-600">
                {preview.uniqueRouteGroupsToProcess} grup unik masuk antrean
              </div>
            </div>
            <div className="rounded-lg border border-amber-200 bg-amber-50/40 p-3">
              <div className="text-[11px] text-amber-800">Ditahan (Review / Final)</div>
              <div className="mt-0.5 font-display text-xl font-bold text-amber-800 tabular-nums">
                {(
                  preview.needsReviewHeld +
                  preview.failedFinalHeld +
                  preview.notExportableHeld
                ).toLocaleString('id-ID')}
              </div>
              <div className="text-[10px] text-amber-800">Tidak diproses otomatis</div>
            </div>
          </div>

          {/* Detailed Queue Breakdown Table */}
          <div className="rounded-lg border border-slate-200 bg-white">
            <div className="border-b border-slate-100 bg-slate-50 px-4 py-2 font-semibold text-slate-800">
              Rincian Kategori Status Saat Import
            </div>
            <div className="grid grid-cols-1 divide-y divide-slate-100 sm:grid-cols-2 sm:divide-y-0">
              <div className="flex justify-between border-b border-slate-100 px-4 py-2 sm:border-r">
                <span className="text-slate-600">Belum dihitung (NOT_CALCULATED)</span>
                <span className="font-mono font-semibold text-slate-900 tabular-nums">
                  {preview.notCalculatedQueued}
                </span>
              </div>
              <div className="flex justify-between border-b border-slate-100 px-4 py-2">
                <span className="text-slate-600">Gagal sementara (FAILED_RETRYABLE)</span>
                <span className="font-mono font-semibold text-amber-700 tabular-nums">
                  {preview.failedRetryableQueued}
                </span>
              </div>
              <div className="flex justify-between border-b border-slate-100 px-4 py-2 sm:border-r">
                <span className="text-slate-600">Terputus (INTERRUPTED_RESUMABLE)</span>
                <span className="font-mono font-semibold text-blue-700 tabular-nums">
                  {preview.interruptedResumableQueued}
                </span>
              </div>
              <div className="flex justify-between border-b border-slate-100 px-4 py-2">
                <span className="text-slate-600">Simulasi (SIMULATION_ONLY → hitung LIVE)</span>
                <span className="font-mono font-semibold text-indigo-700 tabular-nums">
                  {preview.simulationRecalcQueued}
                </span>
              </div>
              <div className="flex justify-between border-b border-slate-100 px-4 py-2 sm:border-b-0 sm:border-r">
                <span className="text-slate-600">Input rute berubah (NEEDS_RECALCULATION)</span>
                <span className="font-mono font-semibold text-rose-700 tabular-nums">
                  {preview.needsRecalculationQueued}
                </span>
              </div>
              <div className="flex justify-between px-4 py-2">
                <span className="text-slate-600">Perlu review / Gagal final / Non-exportable</span>
                <span className="font-mono font-semibold text-slate-700 tabular-nums">
                  {preview.needsReviewHeld} / {preview.failedFinalHeld} / {preview.notExportableHeld}
                </span>
              </div>
            </div>
          </div>

          {/* Warnings */}
          {preview.warnings.length > 0 && (
            <div className="space-y-1.5 rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-amber-950">
              {preview.warnings.map((w, idx) => (
                <div key={idx} className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                  <span>{w}</span>
                </div>
              ))}
            </div>
          )}

          {/* Explicit Conflict Resolution Panel (NEVER silent overwrite!) */}
          {preview.conflicts.length > 0 && (
            <div className="space-y-3 rounded-lg border border-rose-200 bg-rose-50/50 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="font-display text-xs font-bold text-rose-900">
                    Konflik Hasil Valid Berbeda ({preview.conflicts.length} responden)
                  </h3>
                  <p className="mt-0.5 text-[11px] text-rose-800">
                    Sistem tidak menimpa hasil secara diam-diam. Pilih versi yang benar untuk setiap
                    responden berikut:
                  </p>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const next: Record<string, ConflictResolutionChoice> = {};
                      for (const c of preview.conflicts) next[c.respondentId] = 'KEEP_EXISTING';
                      setResolutions(next);
                    }}
                    className="rounded border border-rose-300 bg-white px-2.5 py-1 text-[11px] font-medium text-rose-900 hover:bg-rose-100"
                  >
                    Semua: Pertahankan Lama
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const next: Record<string, ConflictResolutionChoice> = {};
                      for (const c of preview.conflicts) next[c.respondentId] = 'USE_IMPORTED';
                      setResolutions(next);
                    }}
                    className="rounded border border-rose-300 bg-white px-2.5 py-1 text-[11px] font-medium text-rose-900 hover:bg-rose-100"
                  >
                    Semua: Pakai File Import
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                {preview.conflicts.map((conflict) => {
                  const chosen = resolutions[conflict.respondentId];
                  return (
                    <div
                      key={conflict.respondentId}
                      className="rounded-lg border border-rose-200 bg-white p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-mono font-bold text-slate-900">
                          {conflict.respondentId}
                        </span>
                        <span className="text-[11px] text-slate-500">{conflict.reason}</span>
                      </div>
                      <div className="mt-2 grid grid-cols-1 gap-2 sm:grid-cols-2">
                        <label
                          className={`flex cursor-pointer items-start gap-2 rounded-md border p-2 text-[11px] ${
                            chosen === 'KEEP_EXISTING'
                              ? 'border-[#1E3A8A] bg-blue-50/50'
                              : 'border-slate-200 hover:bg-slate-50'
                          }`}
                        >
                          <input
                            type="radio"
                            name={`conflict-${conflict.respondentId}`}
                            checked={chosen === 'KEEP_EXISTING'}
                            onChange={() =>
                              setResolutions((prev) => ({
                                ...prev,
                                [conflict.respondentId]: 'KEEP_EXISTING',
                              }))
                            }
                            className="mt-0.5"
                          />
                          <div>
                            <div className="font-semibold text-slate-900">
                              Pertahankan Hasil Lama: {conflict.existingDistanceKm.toFixed(2)} km
                            </div>
                            <div className="text-slate-500">
                              v{conflict.existingResultVersion} · {conflict.existingProvider} ·{' '}
                              {conflict.existingCompletedAt.slice(0, 19)}
                            </div>
                          </div>
                        </label>
                        <label
                          className={`flex cursor-pointer items-start gap-2 rounded-md border p-2 text-[11px] ${
                            chosen === 'USE_IMPORTED'
                              ? 'border-[#1E3A8A] bg-blue-50/50'
                              : 'border-slate-200 hover:bg-slate-50'
                          }`}
                        >
                          <input
                            type="radio"
                            name={`conflict-${conflict.respondentId}`}
                            checked={chosen === 'USE_IMPORTED'}
                            onChange={() =>
                              setResolutions((prev) => ({
                                ...prev,
                                [conflict.respondentId]: 'USE_IMPORTED',
                              }))
                            }
                            className="mt-0.5"
                          />
                          <div>
                            <div className="font-semibold text-slate-900">
                              Gunakan File Import: {conflict.importedDistanceKm.toFixed(2)} km
                            </div>
                            <div className="text-slate-500">
                              v{conflict.importedResultVersion} · {conflict.importedProvider} ·{' '}
                              {conflict.importedCompletedAt.slice(0, 19)}
                            </div>
                          </div>
                        </label>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex flex-col-reverse items-stretch justify-between gap-3 border-t border-slate-200 bg-slate-50 px-6 py-4 sm:flex-row sm:items-center">
          <div className="text-[11px] text-slate-600">
            {unresolvedConflictCount > 0
              ? `Selesaikan ${unresolvedConflictCount} konflik terlebih dahulu sebelum melanjutkan.`
              : `Setelah konfirmasi: ${preview.completedValidSkipped} hasil valid dilewati, ${preview.totalAutoQueuedRespondents} responden siap dilanjutkan.`}
          </div>
          <div className="flex items-center justify-end gap-2.5">
            <button
              type="button"
              onClick={onCancel}
              className="rounded-lg border border-slate-300 bg-white px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Batal
            </button>
            <button
              type="button"
              disabled={!canConfirm}
              onClick={() => onConfirm(resolutions)}
              className="rounded-lg bg-[#1E3A8A] px-5 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1E40AF] disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-500"
            >
              Konfirmasi Import &amp; Siapkan Antrean
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
