import {useEffect, useMemo, useRef, useState, type ChangeEvent} from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Download,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type {
  ApiConnectionStatus,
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

type SettingsTab = 'api_manager' | 'general';

interface SlotFormDraft {
  alias: string;
  projectLabel: string;
  priority: number;
  apiKey: string;
  showKey: boolean;
}

interface SlotFeedback {
  tone: 'success' | 'error' | 'info';
  text: string;
}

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
  onRefreshSecretManager: () => Promise<void>;
  onSaveSlotKey: (
    slotId: ApiSlotId,
    data: {apiKey: string; alias?: string; projectLabel?: string; priority?: number}
  ) => Promise<{ok: true; message: string}>;
  onAddSlot: () => Promise<ApiSlotId>;
  onToggleSafeFailover: (enabled: boolean) => Promise<void>;
  onUpdateSlot: (
    slotId: ApiSlotId,
    data: {alias: string; projectLabel: string; priority: number}
  ) => Promise<void>;
  onActivateSlot: (slotId: ApiSlotId) => Promise<void>;
  onTestSlot: (slotId: ApiSlotId) => Promise<void>;
  onResetSlot: (slotId: ApiSlotId) => Promise<void>;
  onUpdateSettings: (updater: (prev: NonSecretAppSettings) => NonSecretAppSettings) => void;
  onImportLegacyCacheJson: (fileName: string, jsonText: string) => void;
  onExportBackupJson: () => void;
  onResetWorkspace: () => void;
}

function connectionStatusBadgeClass(status: ApiConnectionStatus): string {
  switch (status) {
    case 'CONNECTED':
      return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    case 'SAVED':
      return 'bg-blue-50 text-[#1E3A8A] border-blue-200';
    case 'API NOT ENABLED':
    case 'BILLING ERROR':
    case 'QUOTA EXCEEDED':
      return 'bg-amber-50 text-amber-800 border-amber-200';
    case 'INVALID KEY':
    case 'CONNECTION ERROR':
      return 'bg-rose-50 text-rose-700 border-rose-200';
    case 'EMPTY':
    default:
      return 'bg-slate-100 text-slate-500 border-slate-200';
  }
}

function connectionStatusDotClass(status: ApiConnectionStatus): string {
  switch (status) {
    case 'CONNECTED':
      return 'bg-emerald-500';
    case 'SAVED':
      return 'bg-[#1E3A8A]';
    case 'API NOT ENABLED':
    case 'BILLING ERROR':
    case 'QUOTA EXCEEDED':
      return 'bg-amber-500';
    case 'INVALID KEY':
    case 'CONNECTION ERROR':
      return 'bg-rose-500';
    case 'EMPTY':
    default:
      return 'bg-slate-300';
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
  onRefreshSecretManager,
  onSaveSlotKey,
  onAddSlot,
  onToggleSafeFailover,
  onUpdateSlot,
  onActivateSlot,
  onTestSlot,
  onResetSlot,
  onUpdateSettings,
  onImportLegacyCacheJson,
  onExportBackupJson,
  onResetWorkspace,
}: SettingsDrawerProps) {
  const [activeTab, setActiveTab] = useState<SettingsTab>('api_manager');
  const [destAddressInput, setDestAddressInput] = useState(settings.destination.formattedAddress);
  const [confirmReset, setConfirmReset] = useState(false);
  const [confirmDeleteSlotId, setConfirmDeleteSlotId] = useState<ApiSlotId | null>(null);
  const [expandedSlotIds, setExpandedSlotIds] = useState<Record<string, boolean>>({SLOT_01: true});
  const [draftsBySlot, setDraftsBySlot] = useState<Partial<Record<ApiSlotId, SlotFormDraft>>>({});
  const [savingSlotId, setSavingSlotId] = useState<ApiSlotId | null>(null);
  const [deletingSlotId, setDeletingSlotId] = useState<ApiSlotId | null>(null);
  const [isAddingSlot, setIsAddingSlot] = useState(false);
  const [isUpdatingFailover, setIsUpdatingFailover] = useState(false);
  const [feedbackBySlot, setFeedbackBySlot] = useState<Partial<Record<ApiSlotId, SlotFeedback>>>({});
  const [globalApiNotice, setGlobalApiNotice] = useState<SlotFeedback | null>(null);
  const [showSecretGuideManual, setShowSecretGuideManual] = useState(false);
  const [legacyError, setLegacyError] = useState<string | null>(null);
  const legacyFileRef = useRef<HTMLInputElement>(null);

  // Sync destination input when settings change externally
  useEffect(() => {
    setDestAddressInput(settings.destination.formattedAddress);
  }, [settings.destination.formattedAddress]);

  // Security hygiene: immediately purge any unsaved API Key text drafts from React state when drawer closes
  useEffect(() => {
    if (!isOpen) {
      setDraftsBySlot({});
      setConfirmDeleteSlotId(null);
      setGlobalApiNotice(null);
      return;
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  // Keep draft metadata in sync with backend slot summary without overwriting an unsaved key being typed
  useEffect(() => {
    if (!slotsSummary) return;
    setDraftsBySlot((prev) => {
      const next: Partial<Record<ApiSlotId, SlotFormDraft>> = {...prev};
      for (const slot of slotsSummary.slots) {
        const existing = prev[slot.slotId];
        if (!existing) {
          next[slot.slotId] = {
            alias: slot.alias,
            projectLabel: slot.projectLabel,
            priority: slot.priority,
            apiKey: '',
            showKey: false,
          };
        }
      }
      return next;
    });
  }, [slotsSummary]);

  const visibleSlots = useMemo(() => {
    const allSlots = slotsSummary?.slots || [];
    const visibleSet = new Set(slotsSummary?.visibleSlotIds || ['SLOT_01']);
    return allSlots
      .filter((s) => visibleSet.has(s.slotId) || s.isConfigured || s.isActive)
      .sort((a, b) => a.priority - b.priority || a.slotNumber - b.slotNumber);
  }, [slotsSummary]);

  if (!isOpen) return null;

  const currentProfileKey =
    Object.entries(DEFAULT_DEPARTURE_PROFILES).find(
      ([, prof]) =>
        prof.mode === settings.departureProfile.mode &&
        prof.representativeIsoTime === settings.departureProfile.representativeIsoTime
    )?.[0] || 'UNSPECIFIED_PROVIDER_DEFAULT';

  const secretManager = slotsSummary?.secretManager;
  const isSecretManagerReady = Boolean(secretManager?.ready);
  const activeSlotObj =
    slotsSummary?.slots.find((s) => s.slotId === slotsSummary.activeSlotId) || null;
  const maxSlots = slotsSummary?.maxSlots ?? 10;
  const canAddMoreSlots = visibleSlots.length < maxSlots;

  const getDraft = (slot: ApiSlotPublicView): SlotFormDraft =>
    draftsBySlot[slot.slotId] ?? {
      alias: slot.alias,
      projectLabel: slot.projectLabel,
      priority: slot.priority,
      apiKey: '',
      showKey: false,
    };

  const patchDraft = (slot: ApiSlotPublicView, patch: Partial<SlotFormDraft>) => {
    setDraftsBySlot((prev) => ({
      ...prev,
      [slot.slotId]: {
        ...getDraft(slot),
        ...patch,
      },
    }));
  };

  const toggleExpand = (slotId: ApiSlotId) => {
    setExpandedSlotIds((prev) => ({...prev, [slotId]: !prev[slotId]}));
  };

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

  const handleSaveSlotForm = async (slot: ApiSlotPublicView) => {
    const draft = getDraft(slot);
    const trimmedKey = draft.apiKey.trim();
    const cleanAlias = draft.alias.trim() || slot.alias;
    const cleanProject = draft.projectLabel.trim();
    const cleanPriority = Math.max(1, Math.min(10, Math.round(Number(draft.priority) || slot.slotNumber)));

    setSavingSlotId(slot.slotId);
    setFeedbackBySlot((prev) => ({...prev, [slot.slotId]: undefined}));
    setGlobalApiNotice(null);

    try {
      if (trimmedKey.length > 0) {
        const res = await onSaveSlotKey(slot.slotId, {
          apiKey: trimmedKey,
          alias: cleanAlias,
          projectLabel: cleanProject,
          priority: cleanPriority,
        });
        // Immediately clear raw API key from textbox & hide visibility after secure server save
        setDraftsBySlot((prev) => ({
          ...prev,
          [slot.slotId]: {
            alias: cleanAlias,
            projectLabel: cleanProject,
            priority: cleanPriority,
            apiKey: '',
            showKey: false,
          },
        }));
        setFeedbackBySlot((prev) => ({
          ...prev,
          [slot.slotId]: {
            tone: 'success',
            text: `${res.message} Tekan TEST KONEKSI untuk memverifikasi Places API & Routes API.`,
          },
        }));
      } else {
        await onUpdateSlot(slot.slotId, {
          alias: cleanAlias,
          projectLabel: cleanProject,
          priority: cleanPriority,
        });
        setDraftsBySlot((prev) => ({
          ...prev,
          [slot.slotId]: {
            alias: cleanAlias,
            projectLabel: cleanProject,
            priority: cleanPriority,
            apiKey: '',
            showKey: false,
          },
        }));
        setFeedbackBySlot((prev) => ({
          ...prev,
          [slot.slotId]: {
            tone: 'info',
            text: `Nama, project, dan prioritas ${slot.slotId} berhasil diperbarui.`,
          },
        }));
      }
    } catch (err) {
      setFeedbackBySlot((prev) => ({
        ...prev,
        [slot.slotId]: {
          tone: 'error',
          text:
            err instanceof Error
              ? err.message
              : `Gagal menyimpan konfigurasi ${slot.slotId}.`,
        },
      }));
    } finally {
      setSavingSlotId(null);
    }
  };

  const handleAddNextSlot = async () => {
    setIsAddingSlot(true);
    setGlobalApiNotice(null);
    try {
      const addedSlotId = await onAddSlot();
      setExpandedSlotIds((prev) => ({...prev, [addedSlotId]: true}));
      setGlobalApiNotice({
        tone: 'info',
        text: `${addedSlotId} ditambahkan. Tempel API Key lalu klik SIMPAN untuk menyimpan ke Google Secret Manager.`,
      });
    } catch (err) {
      setGlobalApiNotice({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Maksimal 10 slot API Key telah tercapai.',
      });
    } finally {
      setIsAddingSlot(false);
    }
  };

  const handleDeleteSlotConfirmed = async (slotId: ApiSlotId) => {
    setDeletingSlotId(slotId);
    setConfirmDeleteSlotId(null);
    setFeedbackBySlot((prev) => ({...prev, [slotId]: undefined}));
    try {
      await onResetSlot(slotId);
      setDraftsBySlot((prev) => {
        const next = {...prev};
        delete next[slotId];
        return next;
      });
      setGlobalApiNotice({
        tone: 'info',
        text: `${slotId} telah dihapus dari Google Secret Manager & direset (hasil perhitungan rute tetap aman).`,
      });
    } catch (err) {
      setFeedbackBySlot((prev) => ({
        ...prev,
        [slotId]: {
          tone: 'error',
          text: err instanceof Error ? err.message : `Gagal menghapus ${slotId}.`,
        },
      }));
    } finally {
      setDeletingSlotId(null);
    }
  };

  const handleFailoverToggle = async (checked: boolean) => {
    setIsUpdatingFailover(true);
    setGlobalApiNotice(null);
    try {
      await onToggleSafeFailover(checked);
    } catch (err) {
      setGlobalApiNotice({
        tone: 'error',
        text: err instanceof Error ? err.message : 'Gagal memperbarui pengaturan failover.',
      });
    } finally {
      setIsUpdatingFailover(false);
    }
  };

  const latestReport = legacyReports[legacyReports.length - 1] || null;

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
              API MANAGER (Google Secret Manager), tujuan penelitian, waktu, &amp; backup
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

        {/* Settings Menu Tabs */}
        <div className="flex border-b border-slate-200 bg-slate-50/70 px-6" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'api_manager'}
            onClick={() => setActiveTab('api_manager')}
            className={`inline-flex items-center gap-2 border-b-2 px-3 py-3 text-xs font-semibold transition-colors ${
              activeTab === 'api_manager'
                ? 'border-[#1E3A8A] text-[#1E3A8A]'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <KeyRound className="h-3.5 w-3.5" />
            <span>API MANAGER</span>
            <span className="rounded bg-slate-200/80 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-slate-700 tabular-nums">
              {slotsSummary?.filledCount ?? 0}/{maxSlots}
            </span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'general'}
            onClick={() => setActiveTab('general')}
            className={`inline-flex items-center gap-2 border-b-2 px-3 py-3 text-xs font-semibold transition-colors ${
              activeTab === 'general'
                ? 'border-[#1E3A8A] text-[#1E3A8A]'
                : 'border-transparent text-slate-500 hover:text-slate-800'
            }`}
          >
            <Settings2 className="h-3.5 w-3.5" />
            <span>Rute, Cache &amp; Backup</span>
          </button>
        </div>

        {/* Content */}
        <div className="flex-1 space-y-5 overflow-y-auto px-6 py-5 text-xs">
          {activeTab === 'api_manager' && (
            <>
              {/* Active Slot & Secret Manager Status Strip */}
              <div className="grid grid-cols-3 divide-x divide-slate-200 rounded-lg border border-slate-200 bg-slate-50">
                <div className="p-3">
                  <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
                    Slot Aktif
                  </div>
                  <div className="mt-0.5 flex items-center gap-1.5">
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        activeSlotObj
                          ? connectionStatusDotClass(activeSlotObj.connectionStatus)
                          : 'bg-slate-300'
                      }`}
                    />
                    <span className="truncate font-mono text-xs font-bold text-[#1E3A8A]">
                      {slotsSummary?.activeSlotId || 'SLOT_01'}
                    </span>
                  </div>
                  <div className="mt-0.5 truncate text-[10px] text-slate-500">
                    {activeSlotObj?.alias || 'Maps Project Utama'}
                  </div>
                </div>

                <div className="p-3">
                  <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
                    Slot Terisi
                  </div>
                  <div className="mt-0.5 font-mono text-sm font-bold text-slate-900 tabular-nums">
                    {slotsSummary?.filledCount ?? 0} / {maxSlots}
                  </div>
                  <div className="mt-0.5 text-[10px] text-slate-500">
                    Cadangan: {slotsSummary?.standbyCount ?? 0}
                  </div>
                </div>

                <div className="p-3">
                  <div className="text-[10px] font-medium uppercase tracking-wide text-slate-500">
                    Secret Manager
                  </div>
                  <div className="mt-0.5 flex items-center gap-1">
                    {isSecretManagerReady ? (
                      <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                    ) : (
                      <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-600" />
                    )}
                    <span
                      className={`text-[11px] font-semibold ${
                        isSecretManagerReady ? 'text-emerald-700' : 'text-amber-800'
                      }`}
                    >
                      {isSecretManagerReady ? 'Terhubung' : 'Belum Siap'}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={isCheckingHealth}
                    onClick={() => void onRefreshSecretManager()}
                    className="mt-1 inline-flex items-center gap-1 text-[10px] font-medium text-[#1E3A8A] hover:underline disabled:opacity-50"
                  >
                    <RefreshCw className={`h-2.5 w-2.5 ${isCheckingHealth ? 'animate-spin' : ''}`} />
                    <span>Cek Ulang</span>
                  </button>
                </div>
              </div>

              {/* Google Secret Manager Configuration Banner (Always visible if unconfigured; collapsible if ready) */}
              {!isSecretManagerReady ? (
                <div className="rounded-lg border border-amber-200 bg-amber-50/80 p-3.5 text-amber-950">
                  <div className="flex items-start gap-2">
                    <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                    <div className="min-w-0 flex-1 space-y-2">
                      <div className="font-semibold text-amber-950">
                        Google Secret Manager Belum Dikonfigurasi
                      </div>
                      <p className="leading-relaxed text-[11px] text-amber-900">
                        {secretManager?.message ||
                          'Penyimpanan API Key secara manual mewajibkan Google Secret Manager aktif pada backend. Aplikasi tidak akan diam-diam menyimpan API Key ke localStorage, IndexedDB, file lokal, atau Excel.'}
                      </p>
                      <div className="rounded border border-amber-200/80 bg-white/80 p-2.5">
                        <div className="mb-1 text-[10px] font-semibold uppercase tracking-wide text-amber-900">
                          Petunjuk Konfigurasi Secret Manager
                        </div>
                        <ol className="list-decimal space-y-1 pl-4 text-[11px] leading-relaxed text-slate-700">
                          {(secretManager?.setupSteps || []).map((step, idx) => (
                            <li key={idx}>{step}</li>
                          ))}
                        </ol>
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="rounded-lg border border-emerald-200 bg-emerald-50/60 px-3.5 py-2.5 text-emerald-950">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Lock className="h-3.5 w-3.5 text-emerald-700" />
                      <span className="text-[11px] font-semibold">
                        Google Secret Manager Aktif
                        {secretManager?.projectId ? ` (${secretManager.projectId})` : ''}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowSecretGuideManual((v) => !v)}
                      className="text-[11px] font-medium text-emerald-800 hover:underline"
                    >
                      {showSecretGuideManual ? 'Tutup Info' : 'Detail Keamanan'}
                    </button>
                  </div>
                  {showSecretGuideManual && (
                    <p className="mt-1.5 border-t border-emerald-200/80 pt-1.5 text-[11px] leading-relaxed text-emerald-900">
                      API Key yang Anda simpan dikirim langsung ke backend dan disimpan terenkripsi di
                      Google Secret Manager (prefix <code>{secretManager?.secretPrefix}</code>). Key tidak
                      pernah disimpan di browser, tidak diekspor ke Excel, dan tidak ditampilkan utuh lagi
                      setelah disimpan.
                    </p>
                  )}
                </div>
              )}

              {/* Same-Project Quota Warning */}
              {slotsSummary && slotsSummary.sameProjectConflictLabels.length > 0 && (
                <div className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-amber-900">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                  <p className="leading-relaxed text-[11px]">
                    <strong>Peringatan Project Sama:</strong> Beberapa slot memakai label project{' '}
                    <strong>{slotsSummary.sameProjectConflictLabels.join(', ')}</strong>. Beberapa API key
                    dalam 1 Google Cloud Project berbagi kuota yang sama.
                  </p>
                </div>
              )}

              {/* Safe Priority & Failover Control */}
              <div className="rounded-lg border border-slate-200 bg-white p-3.5">
                <div className="flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="font-semibold text-slate-900">
                      Prioritas Slot &amp; Failover Aman
                    </div>
                    <p className="text-[11px] leading-relaxed text-slate-500">
                      Failover otomatis berpindah ke slot cadangan berstatus{' '}
                      <code className="font-semibold text-emerald-700">CONNECTED</code> pada Google Cloud
                      Project berbeda saat terjadi <strong>QUOTA_EXCEEDED</strong>,{' '}
                      <strong>RATE_LIMITED</strong>, atau error kunci/konfigurasi. Rotasi untuk{' '}
                      <strong>BILLING ERROR</strong> atau <strong>INVALID_REQUEST</strong> tetap dilarang.
                    </p>
                  </div>
                  <label className="inline-flex shrink-0 cursor-pointer items-center gap-2 pt-0.5">
                    <input
                      type="checkbox"
                      disabled={isUpdatingFailover}
                      checked={Boolean(slotsSummary?.failoverPolicy?.safeFailoverEnabled)}
                      onChange={(e) => void handleFailoverToggle(e.target.checked)}
                      className="h-4 w-4 rounded border-slate-300 text-[#1E3A8A] focus:ring-[#1E3A8A]"
                    />
                    <span className="text-[11px] font-medium text-slate-700">Aktif</span>
                  </label>
                </div>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-slate-100 pt-2 text-[10px] text-slate-500">
                  <span>
                    Prioritas: urutan angka kecil (1 = tertinggi) saat memilih cadangan.
                  </span>
                  <span className="font-mono text-slate-700">
                    {slotsSummary?.failoverPolicy?.nextEligibleStandbySlotId
                      ? `Cadangan siap: ${slotsSummary.failoverPolicy.nextEligibleStandbySlotId}`
                      : 'Cadangan terverifikasi: belum ada'}
                  </span>
                </div>
              </div>

              {globalApiNotice && (
                <div
                  className={`rounded-lg border px-3 py-2 text-[11px] ${
                    globalApiNotice.tone === 'error'
                      ? 'border-rose-200 bg-rose-50 text-rose-800'
                      : globalApiNotice.tone === 'success'
                        ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : 'border-blue-200 bg-blue-50 text-slate-800'
                  }`}
                >
                  {globalApiNotice.text}
                </div>
              )}

              {/* Slot List Toolbar */}
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h3 className="font-display text-sm font-semibold text-slate-900">
                    Daftar Slot API Key
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Menampilkan {visibleSlots.length} dari maksimal {maxSlots} slot. Klik slot untuk buka/tutup.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={!canAddMoreSlots || isAddingSlot}
                  onClick={() => void handleAddNextSlot()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-[#1E3A8A] bg-white px-3 py-1.5 text-xs font-semibold text-[#1E3A8A] hover:bg-blue-50 disabled:cursor-not-allowed disabled:border-slate-200 disabled:text-slate-400"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{canAddMoreSlots ? 'Tambah Slot' : 'Maks. 10 Slot'}</span>
                </button>
              </div>

              {/* Expandable / Collapsible Slot Cards */}
              <div className="space-y-2.5 pb-4">
                {visibleSlots.map((slot) => {
                  const isExpanded = Boolean(expandedSlotIds[slot.slotId]);
                  const isTesting = testingSlotId === slot.slotId;
                  const isSaving = savingSlotId === slot.slotId;
                  const isDeleting = deletingSlotId === slot.slotId;
                  const isConfirmDelete = confirmDeleteSlotId === slot.slotId;
                  const draft = getDraft(slot);
                  const feedback = feedbackBySlot[slot.slotId];

                  return (
                    <div
                      key={slot.slotId}
                      data-slot-id={slot.slotId}
                      className={`overflow-hidden rounded-lg border transition-colors ${
                        slot.isActive
                          ? 'border-[#1E3A8A] bg-white'
                          : 'border-slate-200 bg-white'
                      }`}
                    >
                      {/* Collapsible Header */}
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        onClick={() => toggleExpand(slot.slotId)}
                        className={`flex w-full items-center justify-between gap-3 px-3.5 py-3 text-left transition-colors ${
                          slot.isActive ? 'bg-blue-50/40 hover:bg-blue-50/70' : 'hover:bg-slate-50'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span
                              className={`h-2 w-2 shrink-0 rounded-full ${connectionStatusDotClass(
                                slot.connectionStatus
                              )}`}
                            />
                            <span className="font-mono text-[11px] font-bold text-slate-900">
                              {slot.slotId}
                            </span>
                            <span className="truncate font-semibold text-slate-900">
                              {slot.alias}
                            </span>
                            {slot.isActive && (
                              <span className="rounded bg-[#1E3A8A] px-1.5 py-0.5 font-mono text-[9px] font-bold tracking-wide text-white">
                                AKTIF
                              </span>
                            )}
                            <span className="font-mono text-[10px] text-slate-400">
                              P{slot.priority}
                            </span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 font-mono text-[10px] text-slate-500">
                            <span>
                              {slot.maskedKeyHint ? `Key: ${slot.maskedKeyHint}` : 'Key: Belum diisi'}
                            </span>
                            {slot.keySource !== 'NONE' && (
                              <span className="text-slate-400">
                                ({slot.keySource === 'SECRET_MANAGER' ? 'Secret Manager' : 'Env Server'})
                              </span>
                            )}
                            {slot.projectLabel && (
                              <span className="truncate font-sans text-slate-500">
                                · {slot.projectLabel}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-2">
                          <span
                            className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold ${connectionStatusBadgeClass(
                              slot.connectionStatus
                            )}`}
                          >
                            {slot.connectionStatus}
                          </span>
                          {isExpanded ? (
                            <ChevronUp className="h-4 w-4 text-slate-400" />
                          ) : (
                            <ChevronDown className="h-4 w-4 text-slate-400" />
                          )}
                        </div>
                      </button>

                      {/* Expanded Form Body */}
                      {isExpanded && (
                        <div className="space-y-3 border-t border-slate-100 px-3.5 py-3.5">
                          {/* Nama Slot & Project / Priority */}
                          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-12">
                            <label className="block sm:col-span-5">
                              <span className="text-[11px] font-medium text-slate-600">
                                Nama Slot
                              </span>
                              <input
                                type="text"
                                value={draft.alias}
                                onChange={(e) => patchDraft(slot, {alias: e.target.value})}
                                placeholder={`Nama untuk ${slot.slotId}`}
                                className="mt-1 w-full rounded-md border border-slate-200 px-2.5 py-1.5 text-xs text-slate-900 focus:border-[#1E3A8A] focus:outline-none"
                              />
                            </label>
                            <label className="block sm:col-span-5">
                              <span className="text-[11px] font-medium text-slate-600">
                                Google Cloud Project
                              </span>
                              <input
                                type="text"
                                value={draft.projectLabel}
                                onChange={(e) => patchDraft(slot, {projectLabel: e.target.value})}
                                placeholder="mis. trisakti-riset-01"
                                className="mt-1 w-full rounded-md border border-slate-200 px-2.5 py-1.5 text-xs text-slate-900 focus:border-[#1E3A8A] focus:outline-none"
                              />
                            </label>
                            <label className="block sm:col-span-2">
                              <span className="text-[11px] font-medium text-slate-600">
                                Prioritas
                              </span>
                              <input
                                type="number"
                                min={1}
                                max={10}
                                value={draft.priority}
                                onChange={(e) =>
                                  patchDraft(slot, {priority: Number(e.target.value)})
                                }
                                className="mt-1 w-full rounded-md border border-slate-200 px-2 py-1.5 font-mono text-xs text-slate-900 focus:border-[#1E3A8A] focus:outline-none"
                              />
                            </label>
                          </div>

                          {/* API Key Password Input with Show/Hide Toggle */}
                          <div>
                            <label
                              htmlFor={`api-key-input-${slot.slotId}`}
                              className="flex items-center justify-between text-[11px] font-medium text-slate-600"
                            >
                              <span>API Key Google Maps</span>
                              <span className="font-mono text-[10px] text-slate-400">
                                Disimpan di Google Secret Manager
                              </span>
                            </label>
                            <div className="relative mt-1 flex items-center">
                              <input
                                id={`api-key-input-${slot.slotId}`}
                                type={draft.showKey ? 'text' : 'password'}
                                value={draft.apiKey}
                                onChange={(e) => patchDraft(slot, {apiKey: e.target.value})}
                                placeholder={
                                  slot.isConfigured
                                    ? `Tersimpan (${slot.maskedKeyHint}) — tempel key baru untuk mengganti`
                                    : 'Tempel Google Maps API Key di sini...'
                                }
                                autoComplete="off"
                                spellCheck={false}
                                className="w-full rounded-md border border-slate-200 py-1.5 pl-2.5 pr-9 font-mono text-xs text-slate-900 placeholder:font-sans placeholder:text-slate-400 focus:border-[#1E3A8A] focus:outline-none"
                              />
                              <button
                                type="button"
                                onClick={() => patchDraft(slot, {showKey: !draft.showKey})}
                                aria-label={
                                  draft.showKey
                                    ? `Sembunyikan API Key ${slot.slotId}`
                                    : `Tampilkan API Key ${slot.slotId}`
                                }
                                title={draft.showKey ? 'Sembunyikan API Key' : 'Tampilkan API Key'}
                                className="absolute right-1.5 rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-700"
                              >
                                {draft.showKey ? (
                                  <EyeOff className="h-3.5 w-3.5" />
                                ) : (
                                  <Eye className="h-3.5 w-3.5" />
                                )}
                              </button>
                            </div>
                            <p className="mt-1 text-[10px] text-slate-400">
                              Setelah disimpan, API Key tidak pernah ditampilkan utuh lagi dan tidak disimpan di browser.
                            </p>
                          </div>

                          {/* Same-project warning for this slot */}
                          {slot.sameProjectGroupWarning && (
                            <div className="rounded border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[10px] text-amber-900">
                              {slot.sameProjectGroupWarning}
                            </div>
                          )}

                          {/* Per-slot Action Feedback */}
                          {feedback && (
                            <div
                              className={`rounded-md border px-2.5 py-2 text-[11px] leading-relaxed ${
                                feedback.tone === 'error'
                                  ? 'border-rose-200 bg-rose-50 text-rose-800'
                                  : feedback.tone === 'success'
                                    ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                                    : 'border-blue-200 bg-blue-50 text-slate-800'
                              }`}
                            >
                              {feedback.text}
                            </div>
                          )}

                          {/* Action Buttons: SIMPAN, TEST KONEKSI, Jadikan Aktif, HAPUS */}
                          <div className="flex flex-wrap items-center gap-2 pt-0.5">
                            <button
                              type="button"
                              disabled={isSaving || isDeleting}
                              onClick={() => void handleSaveSlotForm(slot)}
                              className="inline-flex items-center gap-1.5 rounded-md bg-[#1E3A8A] px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-[#1E40AF] disabled:opacity-50"
                            >
                              <Save className="h-3.5 w-3.5" />
                              <span>{isSaving ? 'MENYIMPAN...' : 'SIMPAN'}</span>
                            </button>

                            <button
                              type="button"
                              disabled={isTesting || isSaving || isDeleting}
                              onClick={() => {
                                setFeedbackBySlot((prev) => ({...prev, [slot.slotId]: undefined}));
                                void onTestSlot(slot.slotId);
                              }}
                              className="inline-flex items-center gap-1.5 rounded-md border border-slate-200 bg-white px-3 py-1.5 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                            >
                              <CheckCircle2 className="h-3.5 w-3.5 text-emerald-600" />
                              <span>{isTesting ? 'MENGUJI...' : 'TEST KONEKSI'}</span>
                            </button>

                            {!slot.isActive && (
                              <button
                                type="button"
                                disabled={isSaving || isDeleting}
                                onClick={() => void onActivateSlot(slot.slotId)}
                                className="rounded-md border border-blue-200 bg-blue-50 px-2.5 py-1.5 text-[11px] font-semibold text-[#1E3A8A] hover:bg-blue-100"
                              >
                                Jadikan Aktif
                              </button>
                            )}

                            {!isConfirmDelete ? (
                              <button
                                type="button"
                                disabled={isDeleting}
                                onClick={() => setConfirmDeleteSlotId(slot.slotId)}
                                className="ml-auto inline-flex items-center gap-1 rounded-md px-2.5 py-1.5 text-[11px] font-semibold text-rose-700 hover:bg-rose-50 disabled:opacity-50"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                <span>HAPUS</span>
                              </button>
                            ) : (
                              <div className="ml-auto flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={isDeleting}
                                  onClick={() => void handleDeleteSlotConfirmed(slot.slotId)}
                                  className="rounded-md bg-rose-700 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-rose-800"
                                >
                                  {isDeleting ? 'Menghapus...' : 'Ya, Hapus'}
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteSlotId(null)}
                                  className="rounded-md border border-slate-200 px-2 py-1.5 text-[11px] text-slate-600 hover:bg-slate-50"
                                >
                                  Batal
                                </button>
                              </div>
                            )}
                          </div>

                          {/* Probe Status Details */}
                          <div className="rounded-md bg-slate-50 px-2.5 py-2 text-[10px] text-slate-600">
                            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 font-mono">
                              <span
                                className={
                                  slot.placesProbe.state === 'OK'
                                    ? 'text-emerald-700'
                                    : slot.placesProbe.state === 'UNTESTED'
                                      ? 'text-slate-500'
                                      : 'text-rose-700'
                                }
                              >
                                Places API: {slot.placesProbe.state}
                                {slot.placesProbe.latencyMs ? ` (${slot.placesProbe.latencyMs}ms)` : ''}
                              </span>
                              <span
                                className={
                                  slot.routesProbe.state === 'OK'
                                    ? 'text-emerald-700'
                                    : slot.routesProbe.state === 'UNTESTED'
                                      ? 'text-slate-500'
                                      : 'text-rose-700'
                                }
                              >
                                Routes API: {slot.routesProbe.state}
                                {slot.routesProbe.latencyMs ? ` (${slot.routesProbe.latencyMs}ms)` : ''}
                              </span>
                            </div>
                            {slot.lastErrorMessage && (
                              <div className="mt-1 text-rose-700">
                                Detail: {slot.lastErrorMessage}
                              </div>
                            )}
                            <div className="mt-1 flex flex-wrap items-center justify-between gap-1 text-slate-400">
                              <span>
                                Secret: <code>{slot.secretNameHint}</code>
                              </span>
                              {slot.lastTestedAt && (
                                <span>
                                  Uji terakhir: {new Date(slot.lastTestedAt).toLocaleString('id-ID')}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}

                {visibleSlots.length === 0 && (
                  <div className="rounded-lg border border-slate-200 bg-slate-50 p-3 text-slate-600">
                    {providerHealth?.message || 'Memuat konfigurasi API MANAGER...'}
                  </div>
                )}
              </div>
            </>
          )}

          {activeTab === 'general' && (
            <>
              {/* 1. Research Destination */}
              <section className="space-y-2.5 border-b border-slate-100 pb-5">
                <div className="flex items-center justify-between">
                  <h3 className="font-display text-sm font-semibold text-slate-900">
                    1. Tujuan Penelitian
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

              {/* 2. Departure Time Profile */}
              <section className="space-y-2.5 border-b border-slate-100 pb-5">
                <h3 className="font-display text-sm font-semibold text-slate-900">
                  2. Profil Waktu Keberangkatan Transit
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

              {/* 3. Concurrency & Export Privacy */}
              <section className="space-y-4 border-b border-slate-100 pb-5">
                <div className="space-y-2">
                  <h3 className="font-display text-sm font-semibold text-slate-900">
                    3. Max Concurrency Batch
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

                <div className="flex items-start justify-between gap-3 border-t border-slate-100 pt-3">
                  <div>
                    <div className="font-semibold text-slate-900">
                      Auto-Run Setelah Import Master / Paket Lanjutan
                    </div>
                    <p className="mt-0.5 text-[11px] text-slate-500">
                      Default nonaktif (0 API call saat membuka halaman/memuat file). Jika diaktifkan
                      secara eksplisit dan slot API sudah siap, antrean layak proses langsung
                      dijalankan otomatis setelah file diimpor.
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={Boolean(settings.autoRunAfterImport)}
                    onChange={(e) =>
                      onUpdateSettings((prev) => ({
                        ...prev,
                        autoRunAfterImport: e.target.checked,
                      }))
                    }
                    className="mt-1 h-4 w-4 rounded border-slate-300 text-[#1E3A8A]"
                  />
                </div>
              </section>

              {/* 4. Backup & Legacy Cache JSON Validator */}
              <section className="space-y-3 border-b border-slate-100 pb-5">
                <h3 className="font-display text-sm font-semibold text-slate-900">
                  4. Impor Cache / Ekspor Backup JSON (Non-Rahasia)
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

              {/* 5. Workspace Reset */}
              <section className="space-y-2.5 pb-4">
                <h3 className="font-display text-sm font-semibold text-slate-900">
                  5. Reset Workspace Lokal
                </h3>
                <p className="text-[11px] text-slate-500">
                  Menghapus dataset aktif, checkpoint, dan cache lokal IndexedDB untuk memulai sesi baru
                  (API Key di Google Secret Manager tetap aman).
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
            </>
          )}
        </div>
      </div>
    </div>
  );
}
