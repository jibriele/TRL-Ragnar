import {useRef, useState, type ChangeEvent, type DragEvent} from 'react';
import {
  AlertTriangle,
  ArrowRight,
  Download,
  FileSpreadsheet,
  FolderInput,
  ShieldAlert,
  Upload,
} from 'lucide-react';
import type {
  LogicalColumnRole,
  NormalizedRespondentRow,
  WorkbookImportMetadata,
} from '../domain/types';

interface UploadStageProps {
  metadata: WorkbookImportMetadata | null;
  rows: NormalizedRespondentRow[];
  isLoadingFile: boolean;
  importError: string | null;
  onFileSelected: (file: File) => void;
  onImportPortableFile: (file: File) => void;
  onLoadSampleData: () => void;
  onLoadTrisaktiDataset?: () => void;
  onChangeSheet: (sheetName: string) => void;
  onUpdateColumnMapping: (role: LogicalColumnRole, columnName: string | null) => void;
  onProceedToCalculate: () => void;
}

const ROLE_LABELS: Array<{role: LogicalColumnRole; label: string; required?: boolean; helper: string}> = [
  {
    role: 'respondentId',
    label: 'ID Responden',
    helper: 'Jika kosong, dibuatkan ID stabil ROW-000001 dst.',
  },
  {
    role: 'originRaw',
    label: 'Lokasi Asal Mentah',
    required: true,
    helper: 'Alamat jalan, tempat spesifik, atau asal perjalanan.',
  },
  {
    role: 'subdistrict',
    label: 'Kecamatan',
    helper: 'Memvalidasi presisi & membedakan homonim Kota vs Kabupaten.',
  },
  {
    role: 'cityRegency',
    label: 'Kota / Kabupaten',
    helper: 'Konteks administratif resmi untuk proksi konsisten.',
  },
  {
    role: 'modeOutbound1',
    label: 'Moda Pergi Utama (Detail 1)',
    required: true,
    helper: 'Diprioritaskan untuk rute berangkat; dukung `->` dan `|`.',
  },
  {
    role: 'modeOutboundTransit',
    label: 'Moda Transit Pergi (Lanjutan)',
    helper: 'Dirangkai otomatis sebagai segmen multimoda berangkat.',
  },
  {
    role: 'modePrimary',
    label: 'Moda Utama Terstandar',
    helper: 'Dipakai saat detail pergi kosong & untuk cek konflik.',
  },
  {
    role: 'modeReturnIgnored',
    label: 'Moda Pulang (Diabaikan)',
    helper: 'Hanya dicatat read-only; tidak pernah dipakai untuk rute pergi.',
  },
];

export function UploadStage({
  metadata,
  rows,
  isLoadingFile,
  importError,
  onFileSelected,
  onImportPortableFile,
  onLoadSampleData,
  onLoadTrisaktiDataset,
  onChangeSheet,
  onUpdateColumnMapping,
  onProceedToCalculate,
}: UploadStageProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const portableInputRef = useRef<HTMLInputElement>(null);
  const [isDragging, setIsDragging] = useState(false);

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onFileSelected(file);
      e.target.value = '';
    }
  };

  const handlePortableFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onImportPortableFile(file);
      e.target.value = '';
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      onFileSelected(file);
    }
  };

  const previewRows = rows.slice(0, 7);
  const previewHeaders = metadata ? metadata.originalHeaders.slice(0, 8) : [];
  const hasOriginMapping = Boolean(
    metadata?.columnMappings.originRaw.columnName ||
      metadata?.columnMappings.subdistrict.columnName ||
      metadata?.columnMappings.cityRegency.columnName
  );
  const hasModeMapping = Boolean(
    metadata?.columnMappings.modeOutbound1.columnName ||
      metadata?.columnMappings.modePrimary.columnName
  );
  const canProceed = Boolean(metadata && rows.length > 0 && hasOriginMapping && hasModeMapping);

  return (
    <div className="mx-auto max-w-5xl space-y-6">
      <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
        <div>
          <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
            1. Upload File Master Survei
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Unggah file Excel (.xlsx / .xls) atau CSV master responden. Tahap ini melakukan validasi
            kolom lokal dengan <span className="font-medium text-slate-900">0 permintaan API</span>.
          </p>
        </div>
        <a
          href="/templates/Template_Master_Survei_Transportasi_Trisakti.xlsx"
          download
          className="inline-flex shrink-0 items-center gap-1.5 self-start whitespace-nowrap text-sm font-medium text-[#1E3A8A] hover:underline sm:self-auto"
        >
          <Download className="h-4 w-4" />
          Unduh Template Master (.xlsx)
        </a>
      </div>

      {/* Hidden file inputs */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".xlsx,.xls,.csv"
        onChange={handleFileChange}
        className="hidden"
        aria-label="Pilih file master survei"
      />
      <input
        ref={portableInputRef}
        type="file"
        accept=".xlsx"
        onChange={handlePortableFileChange}
        className="hidden"
        aria-label="Pilih file Paket Lanjutan"
      />

      {/* Upload Dropzone */}
      {!metadata ? (
        <div
          onDragOver={(e) => {
            e.preventDefault();
            setIsDragging(true);
          }}
          onDragLeave={() => setIsDragging(false)}
          onDrop={handleDrop}
          className={`rounded-xl border border-dashed bg-white px-6 py-12 text-center transition-colors ${
            isDragging ? 'border-[#1E3A8A] bg-blue-50/40' : 'border-slate-300'
          }`}
        >
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-lg bg-slate-100 text-slate-700">
            <Upload className="h-6 w-6" />
          </div>
          <h2 className="mt-4 font-display text-lg font-semibold text-slate-900">
            Tarik dan lepas file master di sini
          </h2>
          <p className="mt-1 text-sm text-slate-500">
            Mendukung multi-sheet .xlsx, .xls, dan .csv. Nilai asli file tidak akan pernah diubah.
          </p>

          <div className="mt-6 flex flex-wrap items-center justify-center gap-3">
            <button
              type="button"
              disabled={isLoadingFile}
              onClick={() => fileInputRef.current?.click()}
              className="inline-flex items-center gap-2 rounded-lg bg-[#1E3A8A] px-5 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#1E40AF] disabled:opacity-60"
            >
              <FileSpreadsheet className="h-4 w-4" />
              {isLoadingFile ? 'Membaca File...' : 'Pilih File Master (.xlsx / .csv)'}
            </button>
            <button
              type="button"
              disabled={isLoadingFile}
              onClick={onLoadSampleData}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition-colors hover:bg-slate-50"
            >
              Muat Data Contoh (15 Responden)
            </button>
            {onLoadTrisaktiDataset && (
              <button
                type="button"
                disabled={isLoadingFile}
                onClick={onLoadTrisaktiDataset}
                className="inline-flex items-center gap-2 rounded-lg border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-[#1E3A8A] transition-colors hover:bg-blue-50/50"
              >
                Muat Dataset Survei Trisakti (793 Responden)
              </button>
            )}
          </div>

          {/* Portable Checkpoint Account Continuity Callout */}
          <div className="mx-auto mt-7 max-w-2xl rounded-xl border border-blue-200 bg-blue-50/60 px-5 py-4 text-left">
            <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
              <div>
                <div className="text-xs font-bold text-[#1E3A8A]">
                  Pindah Akun AI Studio? Lanjutkan Tanpa Upload Master Ulang
                </div>
                <p className="mt-0.5 text-xs text-slate-600">
                  Import file <strong>Paket Lanjutan (.xlsx)</strong> dari akun sebelumnya. Hasil
                  valid akan otomatis dilewati dan hanya responden belum selesai yang dihitung.
                </p>
              </div>
              <button
                type="button"
                disabled={isLoadingFile}
                onClick={() => portableInputRef.current?.click()}
                className="inline-flex shrink-0 items-center gap-2 whitespace-nowrap rounded-lg border border-[#1E3A8A] bg-white px-4 py-2 text-xs font-semibold text-[#1E3A8A] transition-colors hover:bg-blue-50"
              >
                <FolderInput className="h-4 w-4" />
                <span>IMPORT PAKET LANJUTAN (.XLSX)</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="space-y-6">
          {/* File Metadata & Sheet Selector Bar */}
          <div className="rounded-xl border border-slate-200 bg-white p-5">
            <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
              <div className="flex items-start gap-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-slate-100 text-[#1E3A8A]">
                  <FileSpreadsheet className="h-5 w-5" />
                </div>
                <div>
                  <div className="font-display text-base font-semibold text-slate-900">
                    {metadata.fileName}
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-500">
                    <span className="tabular-nums">
                      {rows.length.toLocaleString('id-ID')} baris responden
                    </span>
                    <span className="tabular-nums">
                      {metadata.originalHeaders.length} kolom asli
                    </span>
                    <span className="tabular-nums">
                      Header di baris ke-{metadata.headerRowIndex + 1}
                    </span>
                    <span className="font-mono text-[11px] text-slate-400">
                      {metadata.datasetFingerprint}
                    </span>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                {metadata.sheetNames.length > 1 && (
                  <label className="flex items-center gap-2 text-xs font-medium text-slate-600">
                    <span>Sheet:</span>
                    <select
                      value={metadata.selectedSheetName}
                      onChange={(e) => onChangeSheet(e.target.value)}
                      className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm text-slate-900 focus:border-[#1E3A8A] focus:outline-none"
                    >
                      {metadata.sheetCandidates.map((cand) => (
                        <option key={cand.sheetName} value={cand.sheetName}>
                          {cand.sheetName} ({cand.dataRowCount} baris)
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <button
                  type="button"
                  onClick={() => portableInputRef.current?.click()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-blue-200 bg-blue-50/60 px-3 py-1.5 text-xs font-semibold text-[#1E3A8A] hover:bg-blue-100/70"
                >
                  <FolderInput className="h-3.5 w-3.5" />
                  <span>Import Paket Lanjutan</span>
                </button>
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  className="rounded-lg border border-slate-200 bg-white px-3 py-1.5 text-sm font-medium text-slate-700 hover:bg-slate-50"
                >
                  Ganti File
                </button>
              </div>
            </div>

            {metadata.hasAmbiguousSheetChoice && (
              <div className="mt-4 flex items-start gap-2.5 rounded-lg bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700" />
                <span>
                  Terdeteksi lebih dari satu sheet kandidat data. Pastikan sheet terpilih (
                  <strong>{metadata.selectedSheetName}</strong>) adalah tabel master responden Anda.
                </span>
              </div>
            )}

            {metadata.hasMacrosOrComplexFeaturesWarning && (
              <div className="mt-3 flex items-start gap-2.5 rounded-lg bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-slate-500" />
                <span>{metadata.hasMacrosOrComplexFeaturesWarning}</span>
              </div>
            )}

            {metadata.piiColumnsDetected.length > 0 && (
              <div className="mt-3 flex items-start gap-2.5 rounded-lg bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-[#1E3A8A]" />
                <span>
                  Kolom sensitif (PII) terdeteksi:{' '}
                  <strong>{metadata.piiColumnsDetected.join(', ')}</strong>. Kolom ini tidak pernah
                  dikirim ke Google Maps API dan dapat dihapus saat ekspor melalui opsi Mode Anonim.
                </span>
              </div>
            )}

            {metadata.dataQualitySummary.warnings.length > 0 && (
              <ul className="mt-3 space-y-1 border-t border-slate-100 pt-3 text-xs text-slate-600">
                {metadata.dataQualitySummary.warnings.map((w, i) => (
                  <li key={i} className="flex items-start gap-2">
                    <span className="mt-1.5 h-1 w-1 shrink-0 rounded-full bg-amber-600" />
                    <span>{w}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Column Auto-Detection & Manual Override */}
          <div className="rounded-xl border border-slate-200 bg-white">
            <div className="border-b border-slate-200 px-5 py-3.5">
              <h2 className="font-display text-sm font-semibold text-slate-900">
                Pemetaan Kolom Otomatis (Dapat Dikoreksi)
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Sistem memetakan kolom lokasi & moda berangkat secara otomatis. Kolom pulang selalu
                diabaikan dari perhitungan rute pergi.
              </p>
            </div>
            <div className="grid grid-cols-1 divide-y divide-slate-100 md:grid-cols-2 md:divide-y-0">
              {ROLE_LABELS.map((item) => {
                const mapping = metadata.columnMappings[item.role];
                return (
                  <div
                    key={item.role}
                    className="flex flex-col justify-between gap-2 border-b border-slate-100 px-5 py-3.5 md:odd:border-r"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <label
                        htmlFor={`map-${item.role}`}
                        className="text-xs font-semibold text-slate-800"
                      >
                        {item.label}
                        {item.required && <span className="ml-0.5 text-rose-600">*</span>}
                      </label>
                      <span
                        className={`font-mono text-[11px] ${
                          mapping.confidence === 'HIGH'
                            ? 'text-emerald-700'
                            : mapping.confidence === 'MEDIUM'
                              ? 'text-amber-700'
                              : 'text-slate-400'
                        }`}
                      >
                        {mapping.confidence === 'NONE' ? 'Tidak terpetakan' : mapping.confidence}
                      </span>
                    </div>
                    <select
                      id={`map-${item.role}`}
                      value={mapping.columnName || ''}
                      onChange={(e) =>
                        onUpdateColumnMapping(item.role, e.target.value ? e.target.value : null)
                      }
                      className="w-full rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-sm text-slate-900 focus:border-[#1E3A8A] focus:outline-none"
                    >
                      <option value="">— Tidak digunakan —</option>
                      {metadata.originalHeaders.map((h) => (
                        <option key={h} value={h}>
                          {h}
                        </option>
                      ))}
                    </select>
                    <span className="text-[11px] text-slate-500">{item.helper}</span>
                  </div>
                );
              })}
            </div>
          </div>

          {/* Preview 5-7 Rows (Original Values Untouched) */}
          <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
            <div className="flex items-center justify-between border-b border-slate-200 px-5 py-3.5">
              <div>
                <h2 className="font-display text-sm font-semibold text-slate-900">
                  Pratinjau Data Asli ({previewRows.length} dari {rows.length} baris)
                </h2>
                <p className="mt-0.5 text-xs text-slate-500">
                  Seluruh nilai mentah dan urutan baris dipertahankan utuh saat ekspor master hasil.
                </p>
              </div>
              {metadata.originalHeaders.length > 8 && (
                <span className="text-xs text-slate-400">
                  Menampilkan 8 dari {metadata.originalHeaders.length} kolom
                </span>
              )}
            </div>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                    <th className="px-3.5 py-2.5 font-mono font-medium">#</th>
                    {previewHeaders.map((h) => (
                      <th key={h} className="whitespace-nowrap px-3.5 py-2.5 font-semibold">
                        {h}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {previewRows.map((row) => (
                    <tr key={row.rowIndex} className="hover:bg-slate-50/70">
                      <td className="px-3.5 py-2 font-mono text-slate-400 tabular-nums">
                        {row.rowIndex + 1}
                      </td>
                      {previewHeaders.map((h) => (
                        <td
                          key={h}
                          className="max-w-[200px] truncate px-3.5 py-2 text-slate-800"
                          title={row.rawCells[h] || ''}
                        >
                          {row.rawCells[h] || <span className="text-slate-300">—</span>}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Primary CTA Footer */}
          <div className="flex flex-col items-stretch justify-between gap-3 sm:flex-row sm:items-center">
            <div className="text-xs text-slate-500">
              {!canProceed
                ? 'Pastikan minimal 1 kolom lokasi asal dan 1 kolom moda perjalanan terpetakan.'
                : 'Siap masuk ke Preflight — belum ada kuota Google Maps API yang digunakan.'}
            </div>
            <button
              type="button"
              disabled={!canProceed}
              onClick={onProceedToCalculate}
              className="inline-flex items-center justify-center gap-2 rounded-lg bg-[#1E3A8A] px-6 py-2.5 text-sm font-semibold text-white transition-colors hover:bg-[#1E40AF] disabled:cursor-not-allowed disabled:bg-slate-300"
            >
              <span>Lanjut ke Preflight & Hitung Jarak</span>
              <ArrowRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}

      {importError && (
        <div className="rounded-lg border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800">
          {importError}
        </div>
      )}
    </div>
  );
}
