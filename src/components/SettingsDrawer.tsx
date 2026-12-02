import {useEffect, useRef, useState, type ChangeEvent} from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  KeyRound,
  RefreshCw,
  RotateCcw,
  Save,
  ShieldAlert,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  ApiSlotId,
  ApiSlotPublicView,
  ApiSlotsSummaryResponse,
  LegacyCacheImportReport,
  NonSecretAppSettings,
} from '../domain/types';
import {
  DEFAULT_TRISAKTI_DESTINATION,
  type ProviderHealthStatus,
} from '../provider/googleMapsGateway';
import {DEFAULT_DEPARTURE_PROFILES} from '../routing/routePolicy';

interface SettingsDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  settings: NonSecretAppSettings;
  providerHealth: ProviderHealthStatus | null;
  slotsSummary: ApiSlotsSummaryResponse | null;
  isCheckingHealth: boolean;
  testingSlotId: ApiSlotId | null;
  legacyReports: LegacyCacheImportReport[];
  onTestConnection: () => void;
  onUpdateSlot: (slotId: ApiSlotId, data: {alias: string; projectLabel: string; priority: number}) => Promise<void>;
  onActivateSlot: (slotId: ApiSlotId) => Promise<void>;
  onTestSlot: (slotId: ApiSlotId) => Promise<void>;
  onResetSlot: (slotId: ApiSlotId) => Promise<void>;
  onUpdateSettings: (updater: (prev: NonSecretAppSettings) => NonSecretAppSettings) => void;
  onImportLegacyCacheJson: (fileName: string, jsonText: string) => void;
  onExportBackupJson: () => void;
  onResetWorkspace: () => void;
}

function slotStatusBadgeClass(status: ApiSlotPublicView['status']): string {
  switch (status) {
    case 'AKTIF':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    case 'CADANGAN':
    case 'TERSIMPAN':
      return 'bg-blue-50 text-[#1E3A8A] border-blue-200';
    case 'BELUM_DIISI':
      return 'bg-slate-100 text-slate-500 border-slate-200';
    case 'KUOTA_HABIS':
    case 'BILLING_BERMASALAH':
    case 'API_BELUM_AKTIF':
    case 'PERLU_PEMERIKSAAN':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    default:
      return 'bg-rose-50 text-rose-700 border-rose-200';
  }
}

export function SettingsDrawer({
  isOpen,
  onClose,
  settings,
  providerHealth,
  slotsSummary,
  isCheckingHealth,
  testingSlotId,
  legacyReports,
  onTestConnection,
  onUpdateSlot,
  onActivateSlot,
  onTestSlot,
  onResetSlot,
  onUpdateSettings,
  onImportLegacyCacheJson,
  onExportBackupJson,
  onResetWorkspace,
}: SettingsDrawerProps) {
  const [destAddressInput, setDestAddressInput] = useState(settings.destination.formattedAddress);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmDeleteSlotId, setConfirmDeleteSlotId] = useState<ApiSlotId | null>(null);
  const [editingSlotId, setEditingSlotId] = useState<ApiSlotId | null>(null);
  const [editAlias, setEditAlias] = useState('');
  const [editProjectLabel, setEditProjectLabel] = useState('');
  const [editPriority, setEditPriority] = useState(1);
  const [slotActionNotice, setSlotActionNotice] = useState<string | null>(null);
  const [showSecretGuide, setShowSecretGuide] = useState(false);
  const [legacyError, setLegacyError] = useState<string | null>(null);
  const legacyFileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const currentProfileKey =
    Object.entries(DEFAULT_DEPARTURE_PROFILES).find(
      ([, prof]) =>
        prof.mode === settings.departureProfile.mode &&
        prof.representativeIsoTime === settings.departureProfile.representativeIsoTime
    )?.[0] || 'UNSPECIFIED_PROVIDER_DEFAULT';

  const handleLegacyFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setLegacyError(null);
    try {
      const text = await file.text();
      onImportLegacyCacheJson(file.name, text);
    } catch (err) {
      setLegacyError(err instanceof Error ? err.message : 'Gagal membaca file JSON.');
    } finally {
      e.target.value = '';
    }
  };

  const startEditingSlot = (slot: ApiSlotPublicView) => {
    setEditingSlotId(slot.slotId);
    setEditAlias(slot.alias);
    setEditProjectLabel(slot.projectLabel);
    setEditPriority(slot.priority);
    setSlotActionNotice(null);
  };

  const handleSaveSlot = async (slotId: ApiSlotId) => {
    try {
      await onUpdateSlot(slotId, {
        alias: editAlias.trim(),
        projectLabel: editProjectLabel.trim(),
        priority: editPriority,
      });
      setEditingSlotId(null);
      setSlotActionNotice(`Metadata ${slotId} tersimpan.`);
    } catch (err) {
      setSlotActionNotice(err instanceof Error ? err.message : 'Gagal menyimpan slot.');
    }
  };

  const latestReport = legacyReports[legacyReports.length - 1] || null;
  const slots = slotsSummary?.slots || [];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Pengaturan Aplikasi"
      className="fixed inset-0 z-50 flex justify-end bg-slate-900/35"
      onClick={onClose}
    >
      <div
        className="flex h-full w-full max-w-xl flex-col border-l border-slate-200 bg-white"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4">
          <div>
            <h2 className="font-display text-base font-bold text-slate-900">Pengaturan</h2>
            <p className="text-xs text-slate-500">
              API Key Manager (10 Slot Backend), tujuan, waktu keberangkatan, cache, & backup
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Tutup Pengaturan"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 space-y-6 overflow-y-auto px-6 py-5 text-xs">
          {/* 1. API KEY MANAGER — MAX 10 BACKEND SLOTS */}
          <section className="space-y-3.5 border-b border-slate-200 pb-6">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-[#1E3A8A]" />
                <h3 className="font-display text-sm font-semibold text-slate-900">
                  1. API Key Manager (Maksimal 10 Slot Server-Side)
                </h3>
              </div>
              <button
                type="button"
                disabled={isCheckingHealth}
                onClick={onTestConnection}
                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${isCheckingHealth ? 'animate-spin' : ''}`} />
                <span>Segarkan Status</span>
              </button>
            </div>

            {/* Slot Summary Counters */}
            <div className="grid grid-cols-3 divide-x divide-slate-200 rounded-lg border border-slate-200 bg-slate-50 text-center">
              <div className="p-2.5">
                <div className="text-[11px] text-slate-500">Slot Terisi</div>
                <div className="font-mono text-sm font-bold text-slate-900 tabular-nums">
                  {slotsSummary?.filledCount ?? 0} / 10
                </div>
              </div>
              <div className="p-2.5">
                <div className="text-[11px] text-slate-500">Slot Aktif</div>
                <div className="font-mono text-sm font-bold text-[#1E3A8A]">
                  {slotsSummary?.activeSlotId || settings.activeSlotId || 'SLOT_01'}
                </div>
              </div>
              <div className="p-2.5">
                <div className="text-[11px] text-slate-500">Cadangan Siap</div>
                <div className="font-mono text-sm font-bold text-emerald-700 tabular-nums">
                  {slotsSummary?.standbyCount ?? 0}
                </div>
              </div>
            </div>

            {/* Same-Project Quota Warning */}
            {slotsSummary && slotsSummary.sameProjectConflictLabels.length > 0 && (
              <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-900">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                <p className="leading-relaxed">
                  <strong>Peringatan Kuota Project Sama:</strong> Beberapa slot berbagi label project{' '}
                  <strong>{slotsSummary.sameProjectConflictLabels.join(', ')}</strong>. Beberapa API key
                  dalam 1 Google Cloud project berbagi kuota yang sama dan tidak menambah batas kuota.
                </p>
              </div>
            )}

            {/* Security & Backend Env Secret Guide */}
            <div className="rounded-lg border border-slate-200 bg-slate-50/80 p-3 text-slate-700">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-1.5 font-semibold text-slate-900">
                  <ShieldAlert className="h-3.5 w-3.5 text-[#1E3A8A]" />
                  <span>Rahasia API Key Hanya Disimpan di Secret Backend</span>
                </span>
                <button
                  type="button"
                  onClick={() => setShowSecretGuide((v) => !v)}
                  className="text-[11px] font-medium text-[#1E3A8A] hover:underline"
                >
                  {showSecretGuide ? 'Sembunyikan Panduan' : 'Panduan Secret'}
                </button>
              </div>
              <p className="mt-1 leading-relaxed text-[11px] text-slate-600">
                Demi keamanan, key mentah tidak pernah dimasukkan lewat browser, tidak masuk{' '}
                <code>localStorage</code>/<code>IndexedDB</code>, dan tidak pernah diekspor ke Excel.
                Ganti slot dilakukan manual dan <strong>tidak menghapus</strong> hasil valid yang sudah selesai.
              </p>
              {showSecretGuide && (
                <div className="mt-2.5 space-y-1.5 border-t border-slate-200 pt-2.5 text-[11px] text-slate-700">
                  <p>
                    1. Aktifkan <strong>Places API (New)</strong> dan <strong>Routes API</strong> + Billing
                    pada Google Cloud Console.
                  </p>
                  <p>
                    2. Atur secret environment server: <code>GOOGLE_MAPS_API_KEY_SLOT_01</code> s.d.{' '}
                    <code>GOOGLE_MAPS_API_KEY_SLOT_10</code> (Slot 01 juga mendukung fallback{' '}
                    <code>GOOGLE_MAPS_API_KEY</code>).
                  </p>
                  <p>
                    3. Jangan memasang pembatasan <em>HTTP Referrer</em> pada API key server proxy; gunakan
                    pembatasan API khusus <em>Places API (New)</em> &amp; <em>Routes API</em>.
                  </p>
                </div>
              )}
            </div>

            {slotActionNotice && (
              <div className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-2 text-slate-800">
                {slotActionNotice}
              </div>
            )}

            {/* 10 Slot List */}
            <div className="space-y-2.5">
              {slots.map((slot) => {
                const isEditing = editingSlotId === slot.slotId;
                const isTesting = testingSlotId === slot.slotId;
                const isConfirmDelete = confirmDeleteSlotId === slot.slotId;

                return (
                  <div
                    key={slot.slotId}
                    className={`rounded-lg border p-3 transition-colors ${
                      slot.isActive
                        ? 'border-[#1E3A8A] bg-blue-50/30'
                        : 'border-slate-200 bg-white'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono text-[11px] font-bold text-slate-900">
                            {slot.slotId}
                          </span>
                          <span className="font-semibold text-slate-900">{slot.alias}</span>
                          <span className="font-mono text-[10px] text-slate-500">
                            P{slot.priority}
                          </span>
                        </div>
                        <div className="mt-0.5 text-[11px] text-slate-600">
                          Project: <span className="font-medium">{slot.projectLabel}</span>
                          {' · '}
                          Env: <code className="text-[10px] text-slate-500">{slot.envVarName}</code>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 font-mono text-[11px]">
                          <span className="text-slate-700">
                            Key: {slot.maskedKeyHint || 'Belum diatur di env'}
                          </span>
                          <span
                            className={
                              slot.placesProbe.state === 'OK'
                                ? 'text-emerald-700'
                                : slot.placesProbe.state === 'UNTESTED'
                                  ? 'text-slate-400'
                                  : 'text-rose-700'
                            }
                          >
                            Places: {slot.placesProbe.state}
                          </span>
                          <span
                            className={
                              slot.routesProbe.state === 'OK'
                                ? 'text-emerald-700'
                                : slot.routesProbe.state === 'UNTESTED'
                                  ? 'text-slate-400'
                                  : 'text-rose-700'
                            }
                          >
                            Routes: {slot.routesProbe.state}
                          </span>
                        </div>
                        {slot.lastTestedAt && (
                          <div className="mt-0.5 text-[10px] text-slate-400">
                            Uji terakhir: {new Date(slot.lastTestedAt).toLocaleString('id-ID')}
                            {slot.lastErrorCategory ? ` · Error: ${slot.lastErrorCategory}` : ''}
                          </div>
                        )}
                        {slot.sameProjectGroupWarning && (
                          <div className="mt-1 text-[10px] text-amber-800">
                            {slot.sameProjectGroupWarning}
                          </div>
                        )}
                      </div>

                      <span
                        className={`shrink-0 rounded border px-2 py-0.5 font-mono text-[10px] font-semibold ${slotStatusBadgeClass(
                          slot.status
                        )}`}
                      >
                        {slot.status}
                      </span>
                    </div>

                    {/* Inline Metadata Editor */}
                    {isEditing ? (
                      <div className="mt-3 space-y-2 border-t border-slate-100 pt-2.5">
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                          <label className="block">
                            <span className="text-[10px] font-medium text-slate-500">Nama / Alias Slot</span>
                            <input
                              type="text"
                              value={editAlias}
                              onChange={(e) => setEditAlias(e.target.value)}
                              className="mt-0.5 w-full rounded border border-slate-200 px-2 py-1 text-xs text-slate-900"
                            />
                          </label>
                          <label className="block">
                            <span className="text-[10px] font-medium text-slate-500">Label Project / Akun</span>
                            <input
                              type="text"
                              value={editProjectLabel}
                              onChange={(e) => setEditProjectLabel(e.target.value)}
                              className="mt-0.5 w-full rounded border border-slate-200 px-2 py-1 text-xs text-slate-900"
                            />
                          </label>
                        </div>
                        <div className="flex items-center justify-between gap-2">
                          <label className="flex items-center gap-2 text-[11px] text-slate-600">
                            <span>Prioritas (1-10):</span>
                            <input
                              type="number"
                              min={1}
                              max={10}
                              value={editPriority}
                              onChange={(e) => setEditPriority(Number(e.target.value))}
                              className="w-16 rounded border border-slate-200 px-2 py-1 font-mono text-xs"
                            />
                          </label>
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => void handleSaveSlot(slot.slotId)}
                              className="inline-flex items-center gap-1 rounded bg-[#1E3A8A] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#1E40AF]"
                            >
                              <Save className="h-3 w-3" />
                              Simpan
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingSlotId(null)}
                              className="rounded border border-slate-200 px-2 py-1 text-[11px] text-slate-600 hover:bg-slate-50"
                            >
                              Batal
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <div className="mt-2.5 flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-2">
                        <button
                          type="button"
                          onClick={() => startEditingSlot(slot)}
                          className="rounded border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50"
                        >
                          Edit Label
                        </button>
                        <button
                          type="button"
                          disabled={isTesting}
                          onClick={() => {
                            setSlotActionNotice(null);
                            void onTestSlot(slot.slotId);
                          }}
                          className="inline-flex items-center gap-1 rounded border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                        >
                          <CheckCircle2 className="h-3 w-3 text-emerald-600" />
                          <span>{isTesting ? 'Menguji...' : 'Uji Koneksi'}</span>
                        </button>
                        {!slot.isActive && (
                          <button
                            type="button"
                            onClick={() => {
                              setSlotActionNotice(null);
                              void onActivateSlot(slot.slotId);
                            }}
                            className="rounded bg-[#1E3A8A] px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-[#1E40AF]"
                          >
                            Jadikan Aktif
                          </button>
                        )}
                        {!isConfirmDelete ? (
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteSlotId(slot.slotId)}
                            className="ml-auto rounded px-2 py-1 text-[11px] text-rose-700 hover:bg-rose-50"
                          >
                            Hapus Slot
                          </button>
                        ) : (
                          <div className="ml-auto flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => {
                                setConfirmDeleteSlotId(null);
                                void onResetSlot(slot.slotId);
                              }}
                              className="rounded bg-rose-700 px-2 py-1 text-[11px] font-semibold text-white"
                            >
                              Konfirmasi Reset
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmDeleteSlotId(null)}
                              className="rounded border border-slate-200 px-2 py-1 text-[11px] text-slate-600"
                            >
                              Batal
                            </button>
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}

              {slots.length === 0 && (
                <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-slate-600">
                  {providerHealth?.message || 'Memuat konfigurasi 10 slot backend...'}
                </div>
              )}
            </div>
          </section>

          {/* 2. Research Destination */}
          <section className="space-y-2.5 border-b border-slate-100 pb-5">
            <div className="flex items-center justify-between">
              <h3 className="font-display text-sm font-semibold text-slate-900">
                2. Tujuan Penelitian
              </h3>
              <button
                type="button"
                onClick={() => {
                  setDestAddressInput(DEFAULT_TRISAKTI_DESTINATION.formattedAddress);
                  onUpdateSettings((prev) => ({
                    ...prev,
                    destination: {...DEFAULT_TRISAKTI_DESTINATION},
                  }));
                }}
                className="inline-flex items-center gap-1 text-[11px] font-medium text-[#1E3A8A] hover:underline"
              >
                <RotateCcw className="h-3 w-3" />
                Default Kampus A
              </button>
            </div>
            <textarea
              rows={2}
              value={destAddressInput}
              onChange={(e) => setDestAddressInput(e.target.value)}
              className="w-full rounded-lg border border-slate-200 px-3 py-2 text-xs text-slate-900 focus:border-[#1E3A8A] focus:outline-none"
            />
            <button
              type="button"
              onClick={() => {
                const trimmed = destAddressInput.trim();
                if (!trimmed) return;
                onUpdateSettings((prev) => ({
                  ...prev,
                  destination: {
                    ...prev.destination,
                    placeId:
                      trimmed === DEFAULT_TRISAKTI_DESTINATION.formattedAddress
                        ? DEFAULT_TRISAKTI_DESTINATION.placeId
                        : `custom_dest_${trimmed.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 32)}`,
                    displayName: trimmed.split(',')[0] || trimmed,
                    formattedAddress: trimmed,
                  },
                }));
              }}
              className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              Simpan Tujuan
            </button>
          </section>

          {/* 3. Departure Time Profile */}
          <section className="space-y-2.5 border-b border-slate-100 pb-5">
            <h3 className="font-display text-sm font-semibold text-slate-900">
              3. Profil Waktu Keberangkatan Transit
            </h3>
            <select
              value={currentProfileKey}
              onChange={(e) => {
                const chosen = DEFAULT_DEPARTURE_PROFILES[e.target.value];
                if (chosen) {
                  onUpdateSettings((prev) => ({...prev, departureProfile: {...chosen}}));
                }
              }}
              className="w-full rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs text-slate-900 focus:border-[#1E3A8A] focus:outline-none"
            >
              {Object.entries(DEFAULT_DEPARTURE_PROFILES).map(([key, prof]) => (
                <option key={key} value={key}>
                  {prof.label}
                </option>
              ))}
            </select>
            <p className="leading-relaxed text-[11px] text-slate-500">
              {settings.departureProfile.methodologyNote}
            </p>
          </section>

          {/* 4. Concurrency & Export Privacy */}
          <section className="space-y-4 border-b border-slate-100 pb-5">
            <div className="space-y-2">
              <h3 className="font-display text-sm font-semibold text-slate-900">
                4. Max Concurrency Batch
              </h3>
              <div className="flex items-center gap-2">
                {[1, 2, 3, 4].map((n) => (
                  <button
                    key={n}
                    type="button"
                    onClick={() => onUpdateSettings((prev) => ({...prev, maxConcurrency: n}))}
                    className={`rounded-lg border px-3.5 py-1.5 font-mono text-xs font-semibold transition-colors ${
                      settings.maxConcurrency === n
                        ? 'border-[#1E3A8A] bg-[#1E3A8A] text-white'
                        : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                    }`}
                  >
                    {n}x
                  </button>
                ))}
              </div>
            </div>

            <div className="flex items-start justify-between gap-3">
              <div>
                <div className="font-semibold text-slate-900">
                  Mode Anonim Saat Unduh Master (.xlsx)
                </div>
                <p className="mt-0.5 text-[11px] text-slate-500">
                  Jika aktif, kolom PII terdeteksi (Nama, Email, NIM, No HP) otomatis dihapus dari
                  workbook hasil.
                </p>
              </div>
              <input
                type="checkbox"
                checked={settings.exportAnonymizedCopy}
                onChange={(e) =>
                  onUpdateSettings((prev) => ({
                    ...prev,
                    exportAnonymizedCopy: e.target.checked,
                  }))
                }
                className="mt-1 h-4 w-4 rounded border-slate-300 text-[#1E3A8A]"
              />
            </div>
          </section>

          {/* 5. Backup & Legacy Cache JSON Validator */}
          <section className="space-y-3 border-b border-slate-100 pb-5">
            <h3 className="font-display text-sm font-semibold text-slate-900">
              5. Impor Cache / Ekspor Backup JSON (Non-Rahasia)
            </h3>
            <p className="leading-relaxed text-[11px] text-slate-500">
              Validator ketat menolak entri Dry-Run/mock, kedaluwarsa (&gt;30 hari), atau tidak cocok
              kebijakan. Ekspor backup hanya berisi hasil valid &amp; checkpoint (tanpa API key).
            </p>
            <input
              ref={legacyFileRef}
              type="file"
              accept=".json"
              onChange={handleLegacyFileChange}
              className="hidden"
            />
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => legacyFileRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <Upload className="h-3.5 w-3.5" />
                <span>Impor Cache JSON</span>
              </button>
              <button
                type="button"
                onClick={onExportBackupJson}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <Download className="h-3.5 w-3.5" />
                <span>Ekspor Backup JSON</span>
              </button>
            </div>

            {legacyError && (
              <div className="rounded-lg bg-rose-50 px-3 py-2 text-rose-700">{legacyError}</div>
            )}

            {latestReport && (
              <div className="space-y-1.5 rounded-lg bg-slate-50 p-3 text-[11px] text-slate-700">
                <div className="font-semibold text-slate-900">
                  Laporan: {latestReport.fileName}
                </div>
                <div className="grid grid-cols-2 gap-1 font-mono tabular-nums">
                  <span>Layak Ulang: {latestReport.eligibleReuseCount}</span>
                  <span>Historis Saja: {latestReport.historicalOnlyCount}</span>
                  <span>Kedaluwarsa: {latestReport.expiredCount}</span>
                  <span>Tidak Cocok: {latestReport.mismatchedCount}</span>
                  <span>Ditolak: {latestReport.rejectedCount}</span>
                  <span>PII Dihapus: {latestReport.piiStrippedCount}</span>
                </div>
              </div>
            )}
          </section>

          {/* 6. Workspace Reset */}
          <section className="space-y-2.5 pb-4">
            <h3 className="font-display text-sm font-semibold text-slate-900">
              6. Reset Workspace Lokal
            </h3>
            <p className="text-[11px] text-slate-500">
              Menghapus dataset aktif, checkpoint, dan cache lokal IndexedDB untuk memulai sesi baru.
            </p>
            {!confirmReset ? (
              <button
                type="button"
                onClick={() => setConfirmReset(true)}
                className="inline-flex items-center gap-1.5 rounded-lg border border-rose-200 bg-white px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>Reset Workspace</span>
              </button>
            ) : (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setConfirmReset(false);
                    onResetWorkspace();
                  }}
                  className="rounded-lg bg-rose-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-rose-800"
                >
                  Ya, Hapus Data Lokal
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmReset(false)}
                  className="rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50"
                >
                  Batal
                </button>
              </div>
            )}
          </section>
        </div>
      </div>
    </div>
  );
}
