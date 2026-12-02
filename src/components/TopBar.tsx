import {Settings} from 'lucide-react';

export type WorkspaceStage = 'upload' | 'calculate' | 'results';

interface TopBarProps {
  activeStage: WorkspaceStage;
  onSelectStage: (stage: WorkspaceStage) => void;
  hasDataset: boolean;
  hasAnyResult: boolean;
  onOpenSettings: () => void;
}

const STAGES: Array<{id: WorkspaceStage; number: string; label: string}> = [
  {id: 'upload', number: '1', label: 'Upload Master'},
  {id: 'calculate', number: '2', label: 'Hitung Jarak'},
  {id: 'results', number: '3', label: 'Hasil & Unduh'},
];

export function TopBar({
  activeStage,
  onSelectStage,
  hasDataset,
  hasAnyResult,
  onOpenSettings,
}: TopBarProps) {
  return (
    <header className="sticky top-0 z-30 border-b border-slate-200 bg-white">
      <div className="mx-auto flex h-16 max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
        {/* Left: Brand Wordmark */}
        <div className="flex min-w-0 items-baseline gap-2.5">
          <span className="font-display text-base font-bold tracking-tight text-slate-900">
            Trisakti Route Lab
          </span>
          <span className="hidden text-xs text-slate-500 sm:inline">
            Master Distance Calculator
          </span>
        </div>

        {/* Center: Clean 3-Stage Single-Line Navigation */}
        <nav aria-label="Tahap kerja utama" className="flex items-center gap-1 sm:gap-6">
          {STAGES.map((st) => {
            const isActive = activeStage === st.id;
            const disabled =
              (st.id === 'calculate' && !hasDataset) ||
              (st.id === 'results' && !hasDataset);

            return (
              <button
                key={st.id}
                type="button"
                disabled={disabled}
                onClick={() => onSelectStage(st.id)}
                className={`relative flex h-16 items-center gap-1.5 whitespace-nowrap px-2 text-sm font-medium transition-colors ${
                  isActive
                    ? 'text-[#1E3A8A]'
                    : disabled
                      ? 'cursor-not-allowed text-slate-300'
                      : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <span className="font-mono text-xs tabular-nums">{st.number}.</span>
                <span>{st.label}</span>
                {st.id === 'results' && hasAnyResult && !isActive && (
                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-600" aria-hidden="true" />
                )}
                {isActive && (
                  <span className="absolute right-0 bottom-0 left-0 h-0.5 bg-[#1E3A8A]" />
                )}
              </button>
            );
          })}
        </nav>

        {/* Right: Single Settings Trigger */}
        <div className="flex items-center">
          <button
            type="button"
            onClick={onOpenSettings}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 transition-colors hover:border-slate-300 hover:bg-slate-50 hover:text-slate-900"
          >
            <Settings className="h-4 w-4 text-slate-500" />
            <span className="hidden sm:inline">Pengaturan</span>
          </button>
        </div>
      </div>
    </header>
  );
}
