import {useMemo, useRef, useState, type ChangeEvent} from 'react';
import {
  AlertTriangle,
  Download,
  Eye,
  FileSpreadsheet,
  FolderInput,
  Leaf,
  Search,
  ShieldCheck,
} from 'lucide-react';
import type {
  OutputCalculationStatus,
  PersistedWorkspaceSnapshot,
  RouteGroup,
} from '../domain/types';
import {
  resolveRowExportOutput,
  type MappedRespondentOutput,
} from '../exporters/masterExporter';
import {
  formatMainModeCategoryLabel,
  hydrateModePlanIfLegacy,
} from '../intelligence/modeParser';

interface ResultsStageProps {
  snapshot: PersistedWorkspaceSnapshot;
  onDownloadMasterExcel: (anonymized: boolean) => void;
  onExportCarbonEmission: () => void;
  onExportPortableCheckpoint: () => void;
  onImportPortableFile: (file: File) => void;
  onInspectRow: (item: MappedRespondentOutput) => void;
}

type StatusFilter = 'ALL' | 'VALID' | 'PROXY' | 'REVIEW_SKIP' | 'SIM_FAIL';

function statusTextClass(status: OutputCalculationStatus): string {
  switch (status) {
    case 'BERHASIL':
    case 'BERHASIL_GOOGLE_MAPS':
    case 'BERHASIL_DARI_CACHE':
      return 'text-emerald-700 font-semibold';
    case 'BERHASIL_DENGAN_PROKSI':
      return 'text-amber-700 font-semibold';
    case 'SIMULASI_BUKAN_HASIL_VALID':
      return 'text-indigo-700 font-semibold';
    case 'PERLU_REVIEW':
    case 'SERVICE_UNVERIFIED':
    case 'TRANSFER_BELUM_TERVERIFIKASI':
    case 'MODE_TIDAK_TERSEDIA':
      return 'text-amber-800 font-medium';
    case 'OUTLIER_JARAK':
    case 'PARTIAL_RESULT':
    case 'INCOMPLETE':
    case 'GAGAL_API':
    case 'GAGAL':
      return 'text-rose-700 font-semibold';
    case 'DILEWATI':
    case 'BELUM_DIPROSES':
      return 'text-slate-500';
  }
}

export function ResultsStage({
  snapshot,
  onDownloadMasterExcel,
  onExportCarbonEmission,
  onExportPortableCheckpoint,
  onImportPortableFile,
  onInspectRow,
}: ResultsStageProps) {
  const [filter, setFilter] = useState<StatusFilter>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const portableInputRef = useRef<HTMLInputElement>(null);

  const handlePortableFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file) {
      onImportPortableFile(file);
      e.target.value = '';
    }
  };

  const mappedRows = useMemo(() => {
    const groupMap = new Map<string, RouteGroup>();
    for (const g of snapshot.routeGroups) {
      groupMap.set(g.routeGroupId, g);
    }
    return snapshot.rows.map((row) =>
      resolveRowExportOutput({
        row,
        group: groupMap.get(row.routeGroupId) || null,
        result: snapshot.results[row.routeFingerprint] || null,
        job: snapshot.jobs[row.routeGroupId] || null,
      })
    );
  }, [snapshot.rows, snapshot.routeGroups, snapshot.results, snapshot.jobs]);

  const counts = useMemo(() => {
    let validApiOrCache = 0;
    let proksi = 0;
    let review = 0;
    let dilewati = 0;
    let simulasi = 0;
    let outlierGagalBelum = 0;

    for (const item of mappedRows) {
      if (
        item.status === 'BERHASIL' ||
        item.status === 'BERHASIL_GOOGLE_MAPS' ||
        item.status === 'BERHASIL_DARI_CACHE'
      ) {
        validApiOrCache++;
      } else if (item.status === 'BERHASIL_DENGAN_PROKSI') {
        proksi++;
      } else if (item.status === 'SIMULASI_BUKAN_HASIL_VALID') {
        simulasi++;
      } else if (
        item.status === 'PERLU_REVIEW' ||
        item.status === 'MODE_TIDAK_TERSEDIA' ||
        item.status === 'SERVICE_UNVERIFIED' ||
        item.status === 'TRANSFER_BELUM_TERVERIFIKASI'
      ) {
        review++;
      } else if (item.status === 'DILEWATI') {
        dilewati++;
      } else {
        outlierGagalBelum++;
      }
    }
    return {validApiOrCache, proksi, review, dilewati, simulasi, outlierGagalBelum};
  }, [mappedRows]);

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return mappedRows.filter((item) => {
      if (
        filter === 'VALID' &&
        item.status !== 'BERHASIL' &&
        item.status !== 'BERHASIL_GOOGLE_MAPS' &&
        item.status !== 'BERHASIL_DARI_CACHE'
      ) {
        return false;
      }
      if (filter === 'PROXY' && item.status !== 'BERHASIL_DENGAN_PROKSI') return false;
      if (
        filter === 'REVIEW_SKIP' &&
        item.status !== 'PERLU_REVIEW' &&
        item.status !== 'DILEWATI' &&
        item.status !== 'MODE_TIDAK_TERSEDIA' &&
        item.status !== 'SERVICE_UNVERIFIED' &&
        item.status !== 'TRANSFER_BELUM_TERVERIFIKASI'
      ) {
        return false;
      }
      if (
        filter === 'SIM_FAIL' &&
        item.status !== 'SIMULASI_BUKAN_HASIL_VALID' &&
        item.status !== 'OUTLIER_JARAK' &&
        item.status !== 'GAGAL_API' &&
        item.status !== 'GAGAL' &&
        item.status !== 'PARTIAL_RESULT' &&
        item.status !== 'INCOMPLETE' &&
        item.status !== 'BELUM_DIPROSES'
      ) {
        return false;
      }

      if (!q) return true;
      return (
        item.row.respondentId.toLowerCase().includes(q) ||
        item.row.routeGroupId.toLowerCase().includes(q) ||
        item.row.geoResolution.originRawCombined.toLowerCase().includes(q) ||
        item.row.modePlan.modeRaw.toLowerCase().includes(q) ||
        (item.row.modePlan.main_mode || '').toLowerCase().includes(q) ||
        (item.row.modePlan.access_mode || '').toLowerCase().includes(q) ||
        (item.row.modePlan.transfer_mode || '').toLowerCase().includes(q) ||
        (item.row.modePlan.egress_mode || '').toLowerCase().includes(q) ||
        item.status.toLowerCase().includes(q) ||
        item.queueStatus.toLowerCase().includes(q)
      );
    });
  }, [mappedRows, filter, searchQuery]);

  const hasPii = (snapshot.metadata?.piiColumnsDetected.length || 0) > 0;
  const visibleSlice = filteredRows.slice(0, 150);

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      <input
        ref={portableInputRef}
        type="file"
        accept=".xlsx"
        onChange={handlePortableFileChange}
        className="hidden"
        aria-label="Import file Paket Lanjutan dari tahap hasil"
      />

      {/* Header & Clearly Separated Export Actions (Section B & K) */}
      <div className="space-y-4">
        <div className="flex flex-col justify-between gap-3 sm:flex-row sm:items-end">
          <div>
            <h1 className="font-display text-2xl font-bold tracking-tight text-slate-900">
              3. Hasil Perhitungan &amp; Ekspor Excel
            </h1>
            <p className="mt-1 text-sm text-slate-600">
              Pilih jenis ekspor sesuai tujuan: <strong>Hasil Emisi Karbon</strong> untuk output
              penelitian final, atau <strong>Paket Lanjutan</strong> untuk pindah akun AI Studio.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => onDownloadMasterExcel(snapshot.settings.exportAnonymizedCopy)}
              className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
            >
              <Download className="h-3.5 w-3.5 text-slate-500" />
              <span>Audit Master 6-Sheet (.xlsx)</span>
            </button>
            {hasPii && !snapshot.settings.exportAnonymizedCopy && (
              <button
                type="button"
                onClick={() => onDownloadMasterExcel(true)}
                className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50"
              >
                <ShieldCheck className="h-3.5 w-3.5 text-slate-500" />
                <span>Versi Anonim</span>
              </button>
            )}
          </div>
        </div>

        {/* Two Distinct Export Cards: Final Research vs Portable Account Transfer */}
        <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
          <div className="flex flex-col justify-between gap-3 rounded-xl border border-emerald-200 bg-white p-4">
            <div>
              <div className="flex items-center gap-2 text-xs font-bold text-emerald-800">
                <Leaf className="h-4 w-4" />
                <span>FILE FINAL PENELITIAN — ANALISIS EMISI KARBON</span>
              </div>
              <p className="mt-1 text-xs text-slate-600">
                4 sheet ringkas &amp; bersih: <strong>RINGKASAN</strong>,{' '}
                <strong>HASIL_RESPONDEN</strong>, <strong>DETAIL_SEGMEN</strong>,{' '}
                <strong>FAKTOR_EMISI</strong>. Tanpa log API, tanpa API key, tanpa metadata debug.
              </p>
            </div>
            <div>
              <button
                type="button"
                onClick={onExportCarbonEmission}
                className="inline-flex items-center gap-2 rounded-lg bg-emerald-700 px-4 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-800"
              >
                <Leaf className="h-4 w-4" />
                <span>EXPORT HASIL EMISI KARBON (.XLSX)</span>
              </button>
            </div>
          </div>

          <div className="flex flex-col justify-between gap-3 rounded-xl border border-blue-200 bg-white p-4">
            <div>
              <div className="flex items-center gap-2 text-xs font-bold text-[#1E3A8A]">
                <FileSpreadsheet className="h-4 w-4" />
                <span>FILE TRANSFER — PINDAH AKUN AI STUDIO</span>
              </div>
              <p className="mt-1 text-xs text-slate-600">
                Membawa master &amp; progres status ke akun baru agar hasil valid dilewati otomatis
                dan hanya responden belum selesai yang dihitung.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={onExportPortableCheckpoint}
                className="inline-flex items-center gap-2 rounded-lg bg-[#1E3A8A] px-4 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-[#1E40AF]"
              >
                <Download className="h-4 w-4" />
                <span>EXPORT PAKET LANJUTAN (.XLSX)</span>
              </button>
              <button
                type="button"
                onClick={() => portableInputRef.current?.click()}
                className="inline-flex items-center gap-2 rounded-lg border border-[#1E3A8A] bg-white px-3.5 py-2.5 text-xs font-semibold text-[#1E3A8A] hover:bg-blue-50"
              >
                <FolderInput className="h-4 w-4" />
                <span>IMPORT PAKET LANJUTAN (.XLSX)</span>
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* Prominent Dry-Run Honesty Watermark Banner */}
      {counts.simulasi > 0 && (
        <div className="flex items-start gap-3 rounded-xl border border-indigo-200 bg-indigo-50/70 px-4 py-3 text-xs text-indigo-950">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-indigo-700" />
          <p className="leading-relaxed">
            <strong>Watermark Simulasi Dry-Run:</strong> Terdapat{' '}
            <strong>{counts.simulasi} baris</strong> berstatus{' '}
            <code>SIMULASI_BUKAN_HASIL_VALID</code> (0 Google Maps API call). Baris simulasi{' '}
            <strong>tidak disimpan</strong> sebagai cache valid dan kolom jarak resminya{' '}
            <strong>dikosongkan</strong> pada Excel <code>MASTER_HASIL</code> agar tidak tercampur
            dengan jarak valid Google Maps.
          </p>
        </div>
      )}

      {/* Compact Summary Metric Strip */}
      <div className="grid grid-cols-2 divide-y divide-slate-200 overflow-hidden rounded-xl border border-slate-200 bg-white sm:grid-cols-5 sm:divide-x sm:divide-y-0">
        <div className="p-4">
          <div className="text-xs text-slate-500">Valid (API / Cache)</div>
          <div className="mt-1 font-display text-2xl font-bold text-emerald-700 tabular-nums">
            {counts.validApiOrCache.toLocaleString('id-ID')}
          </div>
          <div className="text-[11px] text-slate-500">Alamat / tempat spesifik</div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Valid dgn Proksi</div>
          <div className="mt-1 font-display text-2xl font-bold text-amber-700 tabular-nums">
            {counts.proksi.toLocaleString('id-ID')}
          </div>
          <div className="text-[11px] text-slate-500">Proksi kecamatan / kota</div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Perlu Review</div>
          <div className="mt-1 font-display text-2xl font-bold text-amber-800 tabular-nums">
            {counts.review.toLocaleString('id-ID')}
          </div>
          <div className="text-[11px] text-slate-500">Ambigu / transfer / service</div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Dilewati</div>
          <div className="mt-1 font-display text-2xl font-bold text-slate-700 tabular-nums">
            {counts.dilewati.toLocaleString('id-ID')}
          </div>
          <div className="text-[11px] text-slate-500">Kosong / placeholder generik</div>
        </div>
        <div className="p-4">
          <div className="text-xs text-slate-500">Simulasi / Outlier / Belum</div>
          <div className="mt-1 font-display text-2xl font-bold text-indigo-700 tabular-nums">
            {(counts.simulasi + counts.outlierGagalBelum).toLocaleString('id-ID')}
          </div>
          <div className="text-[11px] text-slate-500">Tanpa jarak resmi palsu</div>
        </div>
      </div>

      {/* Filter & Search Bar + Results Table */}
      <div className="overflow-hidden rounded-xl border border-slate-200 bg-white">
        <div className="flex flex-col justify-between gap-3 border-b border-slate-200 px-5 py-3.5 sm:flex-row sm:items-center">
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                ['ALL', `Semua (${mappedRows.length})`],
                ['VALID', `Valid (${counts.validApiOrCache})`],
                ['PROXY', `Proksi (${counts.proksi})`],
                ['REVIEW_SKIP', `Review & Dilewati (${counts.review + counts.dilewati})`],
                ['SIM_FAIL', `Simulasi / Outlier / Belum (${counts.simulasi + counts.outlierGagalBelum})`],
              ] as Array<[StatusFilter, string]>
            ).map(([id, label]) => (
              <button
                key={id}
                type="button"
                onClick={() => setFilter(id)}
                className={`rounded-md px-2.5 py-1.5 text-xs font-medium transition-colors ${
                  filter === id
                    ? 'bg-[#1E3A8A] text-white'
                    : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="relative w-full sm:w-64">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Cari ID, lokasi, moda, grup..."
              className="w-full rounded-lg border border-slate-200 bg-white py-1.5 pr-3 pl-8 text-xs text-slate-900 placeholder:text-slate-400 focus:border-[#1E3A8A] focus:outline-none"
            />
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-slate-200 bg-slate-50 text-slate-600">
                <th className="whitespace-nowrap px-3 py-2.5 font-semibold">ID</th>
                <th className="whitespace-nowrap px-2.5 py-2.5 font-semibold">Grup</th>
                <th className="px-2.5 py-2.5 font-semibold">Lokasi Asal</th>
                <th className="px-2.5 py-2.5 font-semibold">Moda Utama &amp; Rangkaian</th>
                <th className="whitespace-nowrap px-2.5 py-2.5 font-semibold">Presisi</th>
                <th className="whitespace-nowrap px-2.5 py-2.5 text-right font-semibold">
                  Jarak (km)
                </th>
                <th className="whitespace-nowrap px-2.5 py-2.5 font-semibold">Status</th>
                <th className="whitespace-nowrap px-3 py-2.5 text-right font-semibold">Audit</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {visibleSlice.map((item) => {
                const distVal = item.outputFields.Jarak_Total_km;
                const modePlan = hydrateModePlanIfLegacy(item.row.modePlan);
                const primaryDisplay =
                  modePlan.main_mode || String(item.outputFields.Moda_Terpakai) || '';
                const roleHintParts: string[] = [];
                if (modePlan.access_mode) roleHintParts.push(`Pengumpan: ${modePlan.access_mode}`);
                if (modePlan.egress_mode) roleHintParts.push(`Egress: ${modePlan.egress_mode}`);
                const roleHint = roleHintParts.join(' · ');
                const modeTitle = [
                  `Moda Utama: ${primaryDisplay || '—'}`,
                  `Kategori: ${formatMainModeCategoryLabel(modePlan.main_mode_category)}`,
                  `Rangkaian: ${(modePlan.normalized_mode_chain || []).join(' -> ') || '—'}`,
                ].join(' | ');
                return (
                  <tr key={item.row.rowIndex} className="hover:bg-slate-50/80">
                    <td className="whitespace-nowrap px-3 py-2.5 font-mono font-medium text-slate-900">
                      {item.row.respondentId}
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-2.5 font-mono text-slate-500">
                      {item.row.routeGroupId}
                    </td>
                    <td
                      className="max-w-[165px] truncate px-2.5 py-2.5 text-slate-800"
                      title={item.row.geoResolution.originRawCombined}
                    >
                      {item.row.geoResolution.originRawCombined || (
                        <span className="text-slate-400">—</span>
                      )}
                    </td>
                    <td className="max-w-[210px] px-2.5 py-2.5 text-slate-800" title={modeTitle}>
                      <div className="truncate font-medium text-slate-900">
                        {primaryDisplay || <span className="font-normal text-slate-400">—</span>}
                      </div>
                      {roleHint ? (
                        <div className="truncate text-[10px] text-slate-500">{roleHint}</div>
                      ) : null}
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-2.5 font-mono text-[11px] text-slate-600">
                      {item.row.geoResolution.precisionClass}
                    </td>
                    <td className="whitespace-nowrap px-2.5 py-2.5 text-right font-mono font-semibold text-slate-900 tabular-nums">
                      {distVal !== '' ? (
                        `${Number(distVal).toFixed(2)}`
                      ) : item.status === 'SIMULASI_BUKAN_HASIL_VALID' ? (
                        <span className="font-normal text-indigo-600">— (Sim)</span>
                      ) : (
                        <span className="font-normal text-slate-400">—</span>
                      )}
                    </td>
                    <td className={`whitespace-nowrap px-2.5 py-2.5 font-mono text-[11px] ${statusTextClass(item.status)}`}>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span>{item.status}</span>
                        {item.result?.distanceValidation?.hasAnomalyWarning && (
                          <span
                            title={item.result.distanceValidation.anomalyWarningReason || 'Rasio detour geodesik tinggi (diagnostik saja)'}
                            className="rounded border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[9px] font-bold text-amber-800"
                          >
                            WARNING_ANOMALY
                          </span>
                        )}
                      </div>
                      <div className="text-[10px] font-normal text-slate-500">
                        Antrean: {item.queueStatus}
                      </div>
                    </td>
                    <td className="whitespace-nowrap px-3 py-2.5 text-right">
                      <button
                        type="button"
                        aria-label={`Lihat Audit ${item.row.respondentId}`}
                        onClick={() => onInspectRow(item)}
                        className="inline-flex items-center gap-1 text-xs font-medium text-[#1E3A8A] hover:underline"
                      >
                        <Eye className="h-3.5 w-3.5" />
                        <span>Lihat Audit</span>
                      </button>
                    </td>
                  </tr>
                );
              })}

              {visibleSlice.length === 0 && (
                <tr>
                  <td colSpan={8} className="px-4 py-10 text-center text-sm text-slate-500">
                    Tidak ada baris yang cocok dengan filter pencarian saat ini.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {filteredRows.length > visibleSlice.length && (
          <div className="border-t border-slate-100 bg-slate-50 px-5 py-2.5 text-xs text-slate-500">
            Menampilkan {visibleSlice.length} dari {filteredRows.length} baris. Seluruh{' '}
            {snapshot.rows.length} baris lengkap tersedia pada file Excel 6-sheet hasil unduhan.
          </div>
        )}
      </div>
    </div>
  );
}
