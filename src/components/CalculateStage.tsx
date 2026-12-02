import {useRef, useState, type ChangeEvent} from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Download,
  FileSpreadsheet,
  FolderInput,
  KeyRound,
  Leaf,
  Pause,
  Play,
  RefreshCw,
  Settings,
  Square,
} from 'lucide-react';
import type {
  ApiSlotsSummaryResponse,
  NonSecretAppSettings,
  PreflightSummary,
  ProviderExportLicensePolicy,
  WorkspaceCheckpoint,
} from '../domain/types';
import type {PortableStatusSummary} from '../portable/portableCheckpointService';
import type {ProviderHealthStatus} from '../provider/googleMapsGateway';

interface CalculateStageProps {
  preflight: PreflightSummary;
  portableSummary: PortableStatusSummary;
  checkpoint: WorkspaceCheckpoint | null;
  settings: NonSecretAppSettings;
  providerHealth: ProviderHealthStatus | null;
  slotsSummary: ApiSlotsSummaryResponse | null;
  isRunning: boolean;
  isTestingSlot?: boolean;
  storageWarning: string | null;
  exportLicensePolicy: ProviderExportLicensePolicy;
  onChangeExportLicensePolicy: (policy: ProviderExportLicensePolicy) => void;
  onStartBatch: (useDryRun: boolean) => void;
  onPauseBatch: () => void;
  onCancelBatch: () => void;
  onTestActiveSlot?: () => void;
  onExportPortableCheckpoint: () => void;
  onImportPortableFile: (file: File) => void;
  onExportCarbonEmission: () => void;
  onOpenSettings: () => void;
  onGoToResults: () => void;
}

export function CalculateStage({
  preflight,
  portableSummary,
  checkpoint,
  settings,
  providerHealth,
  slotsSummary,
  isRunning,
  isTestingSlot = false,
  storageWarning,
  exportLicensePolicy,
  onChangeExportLicensePolicy,
  onStartBatch,
  onPauseBatch,
  onCancelBatch,
  onTestActiveSlot,
  onExportPortableCheckpoint,
  onImportPortableFile,
  onExportCarbonEmission,
  onOpenSettings,
  onGoToResults,
}: CalculateStageProps) {
  const portableInputRef = useRef<HTMLInputElement>(null);
  const [confirmLiveStart, setConfirmLiveStart] = useState(false);

  const progressPct = portableSummary.progressPct;

  const isPaused = checkpoint?.batchState === 'PAUSED';
  const isCancelled = checkpoint?.batchState === 'CANCELLED';
  const isCompleted =
    checkpoint?.batchState === 'COMPLETED' &&
    (checkpoint?.pendingJobs || 0) === 0 &&
    portableSummary.autoQueueRespondents === 0;
  const hasRemaining =
    portableSummary.autoQueueRespondents > 0 ||
    preflight.apiJobsNeeded > 0 ||
    (checkpoint?.pendingJobs || 0) > 0 ||
    portableSummary.failedRetryable > 0;
  const hasPriorProgress =
    isPaused ||
    isCancelled ||
    portableSummary.completedValid > 0 ||
    (checkpoint?.completedJobs || 0) > 0 ||
    (checkpoint?.cacheHitJobs || 0) > 0 ||
    (checkpoint?.failedJobs || 0) > 0 ||
    (checkpoint?.physicalRequestsUsedInScope || 0) > 0;
  const activeSlot = slotsSummary?.slots.find((s) => s.isActive) || null;
  const hasProxyKey = Boolean(providerHealth?.proxyConfigured || activeSlot?.isConfigured);
  const placesState = activeSlot?.placesProbe.state || providerHealth?.placesApiState || 'UNTESTED';
  const routesState = activeSlot?.routesProbe.state || providerHealth?.routesApiState || 'UNTESTED';
  const liveVerified =
    placesState === 'OK' && routesState === 'OK' && Boolean(providerHealth?.liveVerified ?? true);
  const hasSlotError =
    hasProxyKey &&
    ((placesState !== 'OK' && placesState !== 'UNTESTED') ||
      (routesState !== 'OK' && routesState !== 'UNTESTED'));
  const showStopDiagnostics =
    !isRunning &&
    !isCompleted &&
    (isPaused ||
      isCancelled ||
      Boolean(checkpoint?.stopReasonCode && checkpoint.stopReasonCode !== 'NONE') ||
      Boolean(checkpoint?.pauseReason) ||
      (hasPriorProgress && hasRemaining));

  const handlePortableFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onImportPortableFile(file);
      e.target.value = '';
    }
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <input
        ref={portableInputRef}
        type="file"
        accept=".xlsx"
        onChange={handlePortableFileChange}
        className="hidden"
        aria-label="Import file Paket Lanjutan"
      />

      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            2. Preflight, Hitung Jarak &amp; Pindah Akun
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Tujuan:{' '}
            <span className="font-medium text-slate-900">{settings.destination.formattedAddress}</span>
            {' · '}
            Kebijakan:{' '}
            <span className="font-medium text-slate-900">
              Kepatuhan Moda Responden → Jarak Jaringan Terpendek
            </span>
          </p>
        </div>
        <div className="font-mono text-xs text-slate-500">
          Dataset: <strong className="text-slate-800">{portableSummary.datasetId}</strong>
        </div>
      </div>

      {/* Required Section K Respondent Status Strip */}
      <div className="grid grid-cols-2 divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white sm:grid-cols-6 sm:divide-x sm:divide-y-0">
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Total Responden</div>
          <div className="mt-1 font-display text-2xl font-bold text-slate-900 tabular-nums">
            {portableSummary.totalRespondents.toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500 tabular-nums">
            {preflight.uniqueRouteGroups} grup unik
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Sudah Dihitung Valid</div>
          <div className="mt-1 font-display text-2xl font-bold text-emerald-700 tabular-nums">
            {portableSummary.completedValid.toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-emerald-700">Otomatis dilewati</div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Antrean Siap (QUEUED)</div>
          <div className="mt-1 font-display text-2xl font-bold text-[#1E3A8A] tabular-nums">
            {(
              checkpoint?.queueCounts
                ? checkpoint.queueCounts.QUEUED +
                  checkpoint.queueCounts.CLASSIFIED_READY +
                  checkpoint.queueCounts.PROCESSING
                : portableSummary.notCalculated +
                  portableSummary.interruptedResumable +
                  portableSummary.simulationOnly +
                  portableSummary.needsRecalculation
            ).toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">
            {checkpoint?.pendingJobs ?? portableSummary.autoQueueUniqueGroups} grup antrean
          </div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Gagal Sementara</div>
          <div className="mt-1 font-display text-2xl font-bold text-amber-700 tabular-nums">
            {portableSummary.failedRetryable.toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">Layak coba ulang</div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Perlu Review</div>
          <div className="mt-1 font-display text-2xl font-bold text-rose-700 tabular-nums">
            {(
              portableSummary.needsReview +
              portableSummary.serviceOrTransferUnverified +
              portableSummary.failedFinal +
              portableSummary.notExportable
            ).toLocaleString('id-ID')}
          </div>
          <div className="mt-0.5 text-[11px] text-slate-500">Ditahan sebelum API</div>
        </div>
        <div className="p-4">
          <div className="text-xs font-medium text-slate-500">Progress Valid</div>
          <div className="mt-1 font-display text-2xl font-bold text-slate-900 tabular-nums">
            {portableSummary.progressPct}%
          </div>
          <div className="mt-0.5 text-[11px] text-emerald-700 tabular-nums">
            {preflight.duplicateRowsSaved} duplikat dihemat
          </div>
        </div>
      </div>

      {/* Main Split: Preflight Breakdown + Execution Control */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Preflight Breakdown */}
        <div className="rounded-xl border border-slate-200 bg-white lg:col-span-5">
          <div className="border-b border-slate-200 px-5 py-3.5">
            <h2 className="font-display text-sm font-semibold text-slate-900">
              Ringkasan Preflight Cache-First (0 API Call)
            </h2>
          </div>
          <dl className="divide-y divide-slate-100 text-sm">
            <div className="flex items-center justify-between px-5 py-2.5">
              <dt className="text-slate-600">Cache Hit Layer 1 (Seed JSON)</dt>
              <dd className="font-mono font-semibold text-emerald-700 tabular-nums">
                {preflight.seedCacheEligibleGroups}
              </dd>
            </div>
            <div className="flex items-center justify-between px-5 py-2.5">
              <dt className="text-slate-600">Cache Hit Layer 2 (IndexedDB / Import)</dt>
              <dd className="font-mono font-semibold text-emerald-700 tabular-nums">
                {preflight.indexedDbCacheEligibleGroups}
              </dd>
            </div>
            <div className="flex items-center justify-between px-5 py-2.5">
              <dt className="text-slate-600">Grup Butuh Google Maps Live</dt>
              <dd className="font-mono font-semibold text-slate-900 tabular-nums">
                {preflight.apiJobsNeeded} ({preflight.originLookupsNeeded} lookup asal)
              </dd>
            </div>
            <div className="flex items-center justify-between px-5 py-2.5">
              <dt className="text-slate-600">Estimasi Request Fisik Live</dt>
              <dd className="font-mono font-semibold text-slate-900 tabular-nums">
                {preflight.estimatedPhysicalRequests}
              </dd>
            </div>
            <div className="flex items-center justify-between px-5 py-2.5">
              <dt className="text-slate-600">Moda Eksplisit / Inferensi / Ambigu</dt>
              <dd className="font-mono text-xs font-semibold text-slate-800 tabular-nums">
                {preflight.explicitModeGroups} / {preflight.inferredModeGroups} /{' '}
                <span className="text-amber-700">{preflight.ambiguousModeGroups}</span>
              </dd>
            </div>
            <div className="flex items-center justify-between px-5 py-2.5">
              <dt className="text-slate-600">Asal Spesifik / Proksi / Unresolved</dt>
              <dd className="font-mono text-xs font-semibold text-slate-800 tabular-nums">
                {preflight.exactOrSpecificOriginGroups} /{' '}
                <span className="text-amber-700">{preflight.proxyOriginGroups}</span> /{' '}
                <span className="text-rose-700">{preflight.unresolvedOriginGroups}</span>
              </dd>
            </div>
          </dl>
          <div className="border-t border-slate-100 bg-slate-50/70 px-5 py-3 text-[11px] leading-relaxed text-slate-500">
            {preflight.estimationDisclaimer}
          </div>
        </div>

        {/* Right: Execution Control & Active Slot Status */}
        <div className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-6 lg:col-span-7">
          <div className="space-y-4">
            <div className="flex items-start justify-between gap-4">
              <div>
                <h2 className="font-display text-base font-semibold text-slate-900">
                  Eksekusi Perhitungan Inkremental
                </h2>
                <p className="mt-1 text-xs text-slate-500">
                  Hasil <code>COMPLETED_VALID</code> selalu dilewati (0 API call). Hanya responden
                  yang belum selesai atau gagal sementara yang diproses.
                </p>
              </div>
              <button
                type="button"
                onClick={onOpenSettings}
                className="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-[#1E3A8A] hover:underline"
              >
                <Settings className="h-3.5 w-3.5" />
                Kelola 10 Slot API
              </button>
            </div>

            {/* Active Slot Status Card (Strictly verified Places + Routes, NEVER claims healthy if UNTESTED!) */}
            <div
              className={`rounded-lg border px-4 py-3 text-xs ${
                liveVerified
                  ? 'border-emerald-200 bg-emerald-50/50 text-slate-800'
                  : hasSlotError
                    ? 'border-rose-200 bg-rose-50/60 text-slate-800'
                    : 'border-amber-200 bg-amber-50/60 text-slate-800'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-semibold text-slate-900">
                  <KeyRound className="h-3.5 w-3.5 text-[#1E3A8A]" />
                  <span>
                    Slot Aktif: {activeSlot?.slotId || providerHealth?.activeSlotId || settings.activeSlotId || 'SLOT_01'} —{' '}
                    {activeSlot?.alias ||
                      providerHealth?.activeSlotAlias ||
                      settings.providerProjectScopeLabel}
                  </span>
                </span>
                <div className="flex items-center gap-2">
                  {hasProxyKey && onTestActiveSlot && (
                    <button
                      type="button"
                      disabled={isTestingSlot || isRunning}
                      onClick={onTestActiveSlot}
                      className="rounded border border-slate-300 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                    >
                      {isTestingSlot ? 'Menguji Places & Routes...' : 'Uji Koneksi Slot'}
                    </button>
                  )}
                  <span
                    className={`rounded border px-2 py-0.5 font-mono text-[10px] font-bold ${
                      liveVerified
                        ? 'border-emerald-300 bg-emerald-100 text-emerald-800'
                        : hasSlotError
                          ? 'border-rose-300 bg-rose-100 text-rose-800'
                          : 'border-amber-300 bg-amber-100 text-amber-900'
                    }`}
                  >
                    {liveVerified
                      ? 'MODE LIVE SIAP'
                      : hasSlotError
                        ? 'SLOT BERMASALAH'
                        : hasProxyKey
                          ? 'BELUM TERUJI (UNTESTED)'
                          : 'KEY BELUM DIATUR'}
                  </span>
                </div>
              </div>
              <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-slate-600">
                <span>Project: {activeSlot?.projectLabel || providerHealth?.projectLabel || '—'}</span>
                <span>
                  Key: {activeSlot?.maskedKeyHint || providerHealth?.maskedKeyHint || 'Belum diatur'}
                </span>
                <span>
                  Places API:{' '}
                  <strong className={placesState === 'OK' ? 'text-emerald-700' : placesState === 'UNTESTED' ? 'text-amber-800' : 'text-rose-700'}>
                    {placesState}
                  </strong>
                </span>
                <span>
                  Routes API:{' '}
                  <strong className={routesState === 'OK' ? 'text-emerald-700' : routesState === 'UNTESTED' ? 'text-amber-800' : 'text-rose-700'}>
                    {routesState}
                  </strong>
                </span>
              </div>
              {hasProxyKey && !liveVerified && (
                <p className="mt-1.5 text-[11px] text-slate-600">
                  Slot belum diklaim sehat sebelum Places API dan Routes API sama-sama lolos uji koneksi. Menekan{' '}
                  <strong>LANJUTKAN PERHITUNGAN</strong> akan menguji keduanya otomatis sebelum antrean berjalan.
                </p>
              )}
            </div>

            {storageWarning && (
              <div className="flex items-start gap-2.5 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-xs text-amber-900">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                <span>{storageWarning}</span>
              </div>
            )}

            {/* Clear 7-Field Stop Reason & Checkpoint Diagnostic Panel */}
            {showStopDiagnostics && (
              <div
                className={`space-y-2.5 rounded-lg border px-4 py-3.5 text-xs ${
                  checkpoint?.canAutoContinue === false
                    ? 'border-rose-200 bg-rose-50/70 text-rose-950'
                    : 'border-amber-200 bg-amber-50/80 text-amber-950'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2 font-semibold">
                  <span className="flex items-center gap-2">
                    <AlertTriangle
                      className={`h-4 w-4 shrink-0 ${
                        checkpoint?.canAutoContinue === false ? 'text-rose-700' : 'text-amber-700'
                      }`}
                    />
                    <span>Ringkasan Checkpoint &amp; Penyebab Berhenti</span>
                  </span>
                  {checkpoint?.stopReasonCode && checkpoint.stopReasonCode !== 'NONE' && (
                    <span className="font-mono text-[11px] font-bold">
                      [{checkpoint.stopReasonCode}]
                    </span>
                  )}
                </div>

                <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 border-t border-black/10 pt-2 sm:grid-cols-2">
                  <div>
                    <dt className="text-[11px] opacity-75">Responden terakhir yang berhasil</dt>
                    <dd className="font-mono font-semibold">
                      {checkpoint?.lastCompletedRespondentId || 'Belum ada'}{' '}
                      {checkpoint?.lastCompletedRouteGroupId
                        ? `(${checkpoint.lastCompletedRouteGroupId})`
                        : ''}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] opacity-75">Responden berikutnya yang belum dikerjakan</dt>
                    <dd className="font-mono font-semibold">
                      {checkpoint?.nextPendingRespondentId ||
                        (hasRemaining
                          ? 'Antrean siap diproses (klik LANJUTKAN PERHITUNGAN)'
                          : 'Tidak ada antrean')}{' '}
                      {checkpoint?.nextPendingRouteGroupId
                        ? `(${checkpoint.nextPendingRouteGroupId})`
                        : ''}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] opacity-75">Jumlah berhasil (valid permanen)</dt>
                    <dd className="font-mono font-semibold text-emerald-800">
                      {portableSummary.completedValid} responden ({checkpoint?.completedJobs || 0} API ·{' '}
                      {checkpoint?.cacheHitJobs || 0} Cache/Import)
                    </dd>
                  </div>
                  <div>
                    <dt className="text-[11px] opacity-75">Jumlah gagal / tertahan sementara</dt>
                    <dd className="font-mono font-semibold text-rose-800">
                      {portableSummary.failedRetryable} retryable · {portableSummary.failedFinal} gagal final
                      {' '}({checkpoint?.failedJobs || 0} grup)
                    </dd>
                  </div>
                </dl>

                <div className="space-y-1 border-t border-black/10 pt-2">
                  <div>
                    <span className="font-semibold">Penyebab berhenti: </span>
                    <span>
                      {checkpoint?.stopReasonMessage ||
                        checkpoint?.pauseReason ||
                        'Antrean belum selesai dan siap dilanjutkan dari checkpoint.'}
                    </span>
                  </div>
                  <div>
                    <span className="font-semibold">Dapat dilanjutkan otomatis: </span>
                    <span className="font-mono font-semibold">
                      {checkpoint?.canAutoContinue === false
                        ? 'Tidak (perlu tindakan pada slot/project)'
                        : 'Ya'}
                    </span>
                  </div>
                  <div>
                    <span className="font-semibold">Tindakan yang diperlukan: </span>
                    <span>
                      {checkpoint?.requiredAction ||
                        'Klik LANJUTKAN PERHITUNGAN untuk meneruskan dari checkpoint terakhir.'}
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* Progress Bar */}
            <div className="space-y-2">
              <div className="flex items-center justify-between text-xs">
                <span className="font-medium text-slate-700">
                  {isRunning
                    ? 'Sedang memproses grup rute belum selesai...'
                    : isCompleted
                      ? 'Seluruh antrean layak hitung telah selesai'
                      : isPaused
                        ? 'Dijeda — siap dilanjutkan dari checkpoint'
                        : 'Siap menjalankan perhitungan inkremental'}
                </span>
                <span className="font-mono font-semibold text-slate-900 tabular-nums">
                  {portableSummary.completedValid} / {portableSummary.totalRespondents} valid ({progressPct}%)
                </span>
              </div>
              <div className="h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
                <div
                  className={`h-full transition-all duration-300 ${
                    isPaused ? 'bg-amber-600' : isCompleted ? 'bg-emerald-600' : 'bg-[#1E3A8A]'
                  }`}
                  style={{width: `${progressPct}%`}}
                />
              </div>

              {checkpoint && (
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 pt-1 text-xs text-slate-500 tabular-nums">
                  <span>
                    Valid API: <strong className="text-emerald-700">{checkpoint.completedJobs}</strong>
                  </span>
                  <span>
                    Cache / Import:{' '}
                    <strong className="text-emerald-700">{checkpoint.cacheHitJobs}</strong>
                  </span>
                  {hasRemaining && checkpoint.nextPendingRespondentId && (
                    <span>
                      Antrean Berikutnya:{' '}
                      <strong className="font-mono text-[#1E3A8A]">
                        {checkpoint.nextPendingRespondentId}
                      </strong>
                    </span>
                  )}
                  {(checkpoint.dryRunSimulatedJobs || 0) > 0 && (
                    <span>
                      Simulasi Dry-Run:{' '}
                      <strong className="text-amber-700">{checkpoint.dryRunSimulatedJobs}</strong>
                    </span>
                  )}
                  <span>
                    Request Fisik Google:{' '}
                    <strong className="text-slate-900">
                      {checkpoint.physicalRequestsUsedInScope}
                    </strong>
                  </span>
                </div>
              )}
            </div>
          </div>

          {/* Primary Execution Buttons (Section K) */}
          <div className="mt-5 space-y-3 border-t border-slate-100 pt-5">
            {!isRunning ? (
              <div className="space-y-2.5">
                {confirmLiveStart ? (
                  <div className="space-y-2.5 rounded-lg border border-blue-200 bg-blue-50/70 p-3.5 text-xs">
                    <div className="font-semibold text-[#1E3A8A]">
                      Konfirmasi Lanjutkan Perhitungan LIVE
                    </div>
                    <p className="text-slate-700">
                      Sistem akan <strong>melewati {portableSummary.completedValid} responden valid</strong>{' '}
                      (0 API call) dan memproses{' '}
                      <strong>
                        {portableSummary.autoQueueRespondents} responden belum selesai (
                        {portableSummary.autoQueueUniqueGroups} grup rute unik)
                      </strong>
                      {checkpoint?.nextPendingRespondentId
                        ? ` mulai dari ${checkpoint.nextPendingRespondentId}`
                        : ''}
                      . {portableSummary.needsReview + portableSummary.failedFinal} responden review/final
                      tetap ditahan.
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setConfirmLiveStart(false);
                          onStartBatch(false);
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-[#1E3A8A] px-4 py-2 text-xs font-semibold text-white hover:bg-[#1E40AF]"
                      >
                        <Play className="h-3.5 w-3.5" />
                        <span>Ya, Lanjutkan Dari Checkpoint</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmLiveStart(false)}
                        className="rounded-lg border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
                      >
                        Batal
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
                    <button
                      type="button"
                      disabled={!hasProxyKey || isTestingSlot || (!hasRemaining && isCompleted)}
                      onClick={() => setConfirmLiveStart(true)}
                      className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg bg-[#1E3A8A] px-5 py-3 text-sm font-semibold text-white transition-colors hover:bg-[#1E40AF] disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-600"
                    >
                      {hasPriorProgress ? <RefreshCw className="h-4 w-4" /> : <Play className="h-4 w-4" />}
                      <span>
                        {isCompleted && !hasRemaining
                          ? 'SEMUA ANTREAN SELESAI'
                          : hasPriorProgress
                            ? 'LANJUTKAN PERHITUNGAN'
                            : 'MULAI HITUNG YANG BELUM SELESAI'}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onStartBatch(true)}
                      className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-3 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-50"
                    >
                      <Play className="h-3.5 w-3.5 text-slate-600" />
                      <span>Simulasi Dry-Run (0 API Call)</span>
                    </button>
                  </div>
                )}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-3">
                <button
                  type="button"
                  onClick={onPauseBatch}
                  className="inline-flex flex-1 items-center justify-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-5 py-3 text-sm font-semibold text-amber-900 hover:bg-amber-100"
                >
                  <Pause className="h-4 w-4" />
                  <span>JEDA AMAN</span>
                </button>
                <button
                  type="button"
                  onClick={onCancelBatch}
                  className="inline-flex items-center justify-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-3 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  <Square className="h-4 w-4" />
                  <span>Batalkan</span>
                </button>
              </div>
            )}

            {!isRunning &&
              (portableSummary.completedValid > 0 ||
                (checkpoint?.completedJobs || 0) > 0 ||
                (checkpoint?.cacheHitJobs || 0) > 0 ||
                (checkpoint?.reviewJobs || 0) > 0 ||
                (checkpoint?.failedJobs || 0) > 0) && (
              <button
                type="button"
                onClick={onGoToResults}
                className="inline-flex w-full items-center justify-center gap-2 rounded-lg border border-slate-200 bg-slate-50 px-4 py-2.5 text-sm font-medium text-slate-800 transition-colors hover:bg-slate-100"
              >
                <span>Buka Tahap 3: Tabel Hasil &amp; Download Penelitian</span>
                <ArrowRight className="h-4 w-4" />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Dedicated Account Continuity & Clearly Separated Two-File Export Panel (Sections B, F, G, I, K) */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        {/* Card 1: PAKET LANJUTAN (Transfer / Pindah Akun) */}
        <div className="rounded-xl border border-blue-200 bg-white p-5">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <FileSpreadsheet className="h-4 w-4 text-[#1E3A8A]" />
                <h3 className="font-display text-sm font-bold text-slate-900">
                  Paket Lanjutan — Pindah Akun AI Studio
                </h3>
              </div>
              <p className="mt-1 text-xs text-slate-600">
                File kerja/transfer mandiri (6 sheet) untuk memindahkan master &amp; progres ke akun
                AI Studio lain <strong>tanpa Cloud SQL</strong> dan <strong>tanpa API key</strong>.
              </p>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px]">
            <label htmlFor="license-policy-select" className="font-medium text-slate-600">
              Kebijakan Ekspor Jarak:
            </label>
            <select
              id="license-policy-select"
              value={exportLicensePolicy}
              onChange={(e) =>
                onChangeExportLicensePolicy(e.target.value as ProviderExportLicensePolicy)
              }
              className="rounded-md border border-slate-200 bg-slate-50 px-2 py-1 text-[11px] text-slate-800 focus:border-[#1E3A8A] focus:outline-none"
            >
              <option value="TEMPORARY_CHECKPOINT_30D">
                Checkpoint Sementara ≤30 Hari (Default)
              </option>
              <option value="OPEN_LICENSE_EXPORTABLE">
                Lisensi Riset / Provider Terbuka (Export Penuh)
              </option>
              <option value="STRICT_NO_PROVIDER_DISTANCE_EXPORT">
                Ketat: Tanpa Ekspor Jarak Google Maps (PROVIDER_RESULT_NOT_EXPORTABLE)
              </option>
            </select>
          </div>

          <div className="mt-4 flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={onExportPortableCheckpoint}
              className="inline-flex items-center gap-2 rounded-lg bg-[#1E3A8A] px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-[#1E40AF]"
            >
              <Download className="h-3.5 w-3.5" />
              <span>EXPORT PAKET LANJUTAN (.XLSX)</span>
            </button>
            <button
              type="button"
              disabled={isRunning}
              onClick={() => portableInputRef.current?.click()}
              className="inline-flex items-center gap-2 rounded-lg border border-[#1E3A8A] bg-white px-4 py-2 text-xs font-semibold text-[#1E3A8A] transition-colors hover:bg-blue-50 disabled:opacity-50"
            >
              <FolderInput className="h-3.5 w-3.5" />
              <span>IMPORT PAKET LANJUTAN (.XLSX)</span>
            </button>
          </div>
        </div>

        {/* Card 2: HASIL EMISI KARBON (Final Research Output — Strictly Separated!) */}
        <div className="rounded-xl border border-emerald-200 bg-white p-5">
          <div className="flex items-center gap-2">
            <Leaf className="h-4 w-4 text-emerald-700" />
            <h3 className="font-display text-sm font-bold text-slate-900">
              Hasil Emisi Karbon — Output Final Penelitian
            </h3>
          </div>
          <p className="mt-1 text-xs text-slate-600">
            Workbook penelitian bersih &amp; ringkas (4 sheet:{' '}
            <strong>RINGKASAN, HASIL_RESPONDEN, DETAIL_SEGMEN, FAKTOR_EMISI</strong>). Tanpa log
            API, tanpa fingerprint internal, dan tanpa faktor emisi karangan.
          </p>
          <div className="mt-4 flex flex-wrap items-center gap-2.5">
            <button
              type="button"
              onClick={onExportCarbonEmission}
              className="inline-flex items-center gap-2 rounded-lg bg-emerald-700 px-4 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-800"
            >
              <Leaf className="h-3.5 w-3.5" />
              <span>EXPORT HASIL EMISI KARBON (.XLSX)</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
