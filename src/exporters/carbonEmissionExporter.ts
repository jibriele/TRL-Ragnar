import * as XLSX from 'xlsx';
import type {
  ApprovedEmissionFactor,
  CanonicalModeId,
  NormalizedRespondentRow,
  PersistedWorkspaceSnapshot,
  RouteGroup,
} from '../domain/types';
import {isOfficialValidStatus} from '../automation/jobScheduler';
import {
  formatMainModeCategoryLabel,
  formatSegmentRoleLabel,
  getServiceCategoryForMode,
  hydrateModePlanIfLegacy,
} from '../intelligence/modeParser';
import {scrubSensitiveText} from '../provider/googleMapsGateway';
import {metersToKm2Decimals} from '../routing/distanceValidation';

export const CARBON_FINAL_SHEETS = [
  'RINGKASAN',
  'HASIL_RESPONDEN',
  'DETAIL_SEGMEN',
  'FAKTOR_EMISI',
] as const;

export interface CarbonEmissionExportOptions {
  /** Only factors with non-empty sourceCitation & unit are accepted; NEVER fabricated! */
  approvedEmissionFactors?: Record<string, ApprovedEmissionFactor>;
  /** Round-trip distance is ONLY calculated when methodology explicitly permits symmetric 2x */
  allowSymmetricRoundTrip?: boolean;
  exportedAtIso?: string;
}

export interface CarbonEmissionExportArtifact {
  fileName: string;
  workbook: XLSX.WorkBook;
  buffer: Uint8Array;
  summary: {
    totalRespondents: number;
    validRespondents: number;
    reviewOrIncompleteRespondents: number;
    totalOneWayKm: number;
    respondentsWithCalculatedEmission: number;
    emissionFactorStatus: 'TERSEDIA_SEBAGIAN_ATAU_PENUH' | 'FAKTOR_BELUM_DITETAPKAN';
  };
}

const MODE_LABELS: Record<string, string> = {
  KRL_COMMUTER: 'KRL Commuter Line',
  MRT_JAKARTA: 'MRT Jakarta',
  LRT_JAKARTA: 'LRT Jakarta',
  LRT_JABODEBEK: 'LRT Jabodebek',
  KA_ANTARKOTA: 'Kereta Api Antarkota',
  RAIL_GENERIC: 'Kereta Rel',
  TRANSJAKARTA: 'TransJakarta',
  MIKROTRANS: 'Mikrotrans / JakLingko',
  JAKLINGKO: 'JakLingko',
  ANGKOT: 'Angkutan Kota (Angkot)',
  BUS_UMUM: 'Bus Umum',
  BUS_ANTARKOTA: 'Bus Antarkota',
  TRANSIT_GENERIC: 'Transportasi Umum',
  MOBIL_PRIBADI: 'Mobil Pribadi',
  SEPEDA_MOTOR: 'Sepeda Motor',
  OJOL_MOTOR: 'Ojek Online (Motor)',
  TAKSI_ONLINE: 'Taksi Online (Mobil)',
  TAKSI_KONVENSIONAL: 'Taksi Konvensional',
  BAJAJ: 'Bajaj',
  KENDARAAN_PRIBADI_GENERIK: 'Kendaraan Pribadi (Generik)',
  RIDE_HAILING_GENERIK: 'Ride Hailing (Generik)',
  JALAN_KAKI: 'Jalan Kaki',
  SEPEDA: 'Sepeda',
  UNKNOWN: 'Tidak Diketahui',
};

function anonymizeRespondentId(row: NormalizedRespondentRow, index: number): string {
  const id = row.respondentId.trim();
  // Strip any email/phone-like identifier to guarantee anonymity in research output
  if (!id || /@|\+62|08\d{7,}|\s{2,}/.test(id)) {
    return `RESP-${String(index + 1).padStart(4, '0')}`;
  }
  return id;
}

function buildConciseOrigin(row: NormalizedRespondentRow): string {
  const parts = [
    row.geoResolution.kelurahan,
    row.geoResolution.kecamatan,
    row.geoResolution.kotaKabupaten,
  ].filter(Boolean);
  if (parts.length > 0) return parts.join(', ');
  return row.geoResolution.originRawCombined || '—';
}

function parseWeeklyFrequency(raw: string): number | null {
  const cleaned = raw.trim();
  if (!cleaned) return null;
  const match = cleaned.match(/^\d+(?:[.,]\d+)?/);
  if (!match) return null;
  const n = Number(match[0].replace(',', '.'));
  if (!Number.isFinite(n) || n <= 0 || n > 40) return null;
  return n;
}

function getValidApprovedFactor(
  modeId: CanonicalModeId | string,
  factors: Record<string, ApprovedEmissionFactor> | undefined
): ApprovedEmissionFactor | null {
  if (!factors) return null;
  const f = factors[modeId];
  if (!f) return null;
  // Section J & TEST 8: Factors without an explicit source citation or valid numeric value are NEVER used!
  if (
    !f.sourceCitation ||
    !f.sourceCitation.trim() ||
    !f.unit ||
    !f.unit.trim() ||
    typeof f.factorKgCo2ePerPkm !== 'number' ||
    !Number.isFinite(f.factorKgCo2ePerPkm) ||
    f.factorKgCo2ePerPkm < 0
  ) {
    return null;
  }
  return f;
}

function round4(val: number): number {
  return Math.round(val * 10000) / 10000;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function styleResearchSheet(
  ws: XLSX.WorkSheet,
  aoa: Array<Array<string | number>>,
  twoDecCols: Set<string>,
  fourDecCols: Set<string>
): void {
  if (aoa.length === 0 || aoa[0].length === 0) return;
  const headers = aoa[0].map((h) => String(h));
  ws['!cols'] = headers.map((h, idx) => {
    let maxLen = h.length;
    const limit = Math.min(aoa.length, 250);
    for (let r = 1; r < limit; r++) {
      const v = aoa[r]?.[idx];
      if (v !== undefined && v !== null) {
        maxLen = Math.max(maxLen, String(v).length);
      }
    }
    return {wch: Math.max(12, Math.min(48, maxLen + 3))};
  });

  const range = XLSX.utils.decode_range(ws['!ref'] || 'A1');
  ws['!autofilter'] = {
    ref: XLSX.utils.encode_range({
      s: {r: 0, c: 0},
      e: {r: Math.max(0, range.e.r), c: Math.max(0, range.e.c)},
    }),
  };
  (ws as Record<string, unknown>)['!views'] = [{state: 'frozen', ySplit: 1}];

  for (let c = 0; c < headers.length; c++) {
    const is2 = twoDecCols.has(headers[c]);
    const is4 = fourDecCols.has(headers[c]);
    if (!is2 && !is4) continue;
    for (let r = 1; r < aoa.length; r++) {
      const cell = ws[XLSX.utils.encode_cell({r, c})];
      if (cell && cell.t === 'n') {
        cell.z = is4 ? '0.0000' : '0.00';
      }
    }
  }
}

/**
 * Builds the clean, concise 4-sheet final carbon emission research workbook (Section B & J).
 * Strictly excludes API logs, API keys, raw JSON, internal transfer hashes, and synthetic values.
 */
export function buildCarbonEmissionFinalWorkbook(
  snapshot: PersistedWorkspaceSnapshot,
  options: CarbonEmissionExportOptions = {}
): CarbonEmissionExportArtifact {
  if (!snapshot.metadata || snapshot.rows.length === 0) {
    throw new Error('Tidak ada data responden untuk ekspor Hasil Emisi Karbon.');
  }

  const exportedAtIso = options.exportedAtIso || new Date().toISOString();
  const approvedFactors = options.approvedEmissionFactors ?? snapshot.approvedEmissionFactors;
  const allowSymmetricRoundTrip = Boolean(options.allowSymmetricRoundTrip);
  const destinationLabel = snapshot.settings.destination.formattedAddress;
  const datasetId =
    snapshot.portableState?.datasetId || snapshot.metadata.datasetFingerprint || 'TRISAKTI';

  const groupById = new Map<string, RouteGroup>();
  for (const g of snapshot.routeGroups) groupById.set(g.routeGroupId, g);

  const respondentHeaders = [
    'ID_Responden_Anonim',
    'Asal_Ringkas',
    'Tujuan',
    'Moda_Utama',
    'Kategori_Moda_Utama',
    'Moda_Pengumpan_Access',
    'Moda_Transfer',
    'Moda_Egress',
    'Pola_Perjalanan',
    'Urutan_Moda',
    'Jarak_Satu_Arah_km',
    'Jarak_Pulang_Pergi_km',
    'Faktor_Emisi_kgCO2e_per_pkm',
    'Sumber_Faktor_Emisi',
    'Satuan_Faktor_Emisi',
    'Emisi_Per_Perjalanan_kgCO2e',
    'Frekuensi_Mingguan',
    'Emisi_Mingguan_kgCO2e',
    'Status_Kualitas_Data',
    'Jarak_Moda_Dilaporkan_km',
    'Jarak_Akses_Inferred_km',
    'Emisi_Moda_Dilaporkan_kgCO2e',
    'Emisi_Akses_Inferred_kgCO2e',
    'Label_Estimasi_Rute',
  ];
  const respondentAoa: Array<Array<string | number>> = [respondentHeaders];

  const segmentHeaders = [
    'ID_Responden_Anonim',
    'Nomor_Segmen',
    'Moda_Segmen',
    'Peran_Moda',
    'Kategori_Layanan',
    'Asal_Segmen',
    'Tujuan_Segmen',
    'Jarak_Segmen_km',
    'Faktor_Emisi_Segmen',
    'Emisi_Segmen_kgCO2e',
    'Status_Validasi_Segmen',
    'Mode_Bukti_Segmen',
    'Akses_Inferred',
  ];
  const segmentAoa: Array<Array<string | number>> = [segmentHeaders];

  const observedModeIds = new Set<string>();
  const emittedRespondentIds = new Set<string>();

  let validRespondents = 0;
  let reviewOrIncompleteRespondents = 0;
  let totalOneWayKm = 0;
  let totalTripEmission = 0;
  let respondentsWithCalculatedEmission = 0;

  for (let i = 0; i < snapshot.rows.length; i++) {
    const row = snapshot.rows[i];
    // Prevent duplicate respondent rows
    if (emittedRespondentIds.has(row.respondentId)) continue;
    emittedRespondentIds.add(row.respondentId);

    const anonId = anonymizeRespondentId(row, i);
    const group = groupById.get(row.routeGroupId) || null;
    const result = snapshot.results[row.routeFingerprint] || null;

    const isValid =
      result !== null &&
      result.source !== 'DRY_RUN_MOCK' &&
      result.status !== 'SIMULASI_BUKAN_HASIL_VALID' &&
      isOfficialValidStatus(result.status) &&
      result.totalDistanceMeters !== null &&
      Number.isFinite(result.totalDistanceMeters) &&
      result.totalDistanceMeters > 0;

    const modePlan = hydrateModePlanIfLegacy(row.modePlan);
    const primaryModeId: CanonicalModeId =
      modePlan.primaryMainModeId ||
      modePlan.segments.find((s) => s.segmentRole === 'MAIN_MODE')?.canonicalModeId ||
      modePlan.segments[0]?.canonicalModeId ||
      'UNKNOWN';
    for (const seg of modePlan.segments) {
      observedModeIds.add(seg.canonicalModeId);
    }
    if (modePlan.segments.length === 0) observedModeIds.add('UNKNOWN');

    const modaUtamaLabel =
      modePlan.main_mode ||
      MODE_LABELS[primaryModeId] ||
      modePlan.modeRaw ||
      '—';
    const kategoriModaUtamaLabel = formatMainModeCategoryLabel(modePlan.main_mode_category);
    const accessModeLabel = modePlan.access_mode || '';
    const transferModeLabel = modePlan.transfer_mode || '';
    const egressModeLabel = modePlan.egress_mode || '';
    const polaPerjalanan = modePlan.travel_pattern;
    const urutanModa =
      modePlan.segments.length > 0
        ? modePlan.segments.map((s) => s.canonicalLabel).join(' -> ')
        : modePlan.modeRaw || '—';

    const oneWayKm = isValid ? metersToKm2Decimals(result!.totalDistanceMeters) : null;
    const roundTripKm =
      oneWayKm !== null && allowSymmetricRoundTrip ? round2(oneWayKm * 2) : '';

    if (isValid && oneWayKm !== null) {
      validRespondents++;
      totalOneWayKm += oneWayKm;
    } else {
      reviewOrIncompleteRespondents++;
    }

    // Emission factor lookup (STRICT: never fabricate, never double-count segments!)
    let factorVal: number | '' = '';
    let factorSource = '';
    let factorUnit = '';
    let emissionPerTrip: number | '' = '';
    let observedEmissionVal: number | '' = '';
    let inferredEmissionVal: number | '' = '';
    let qualityStatus = '';

    const segsForSplit = isValid ? result?.segments || [] : [];
    const seenSplit = new Set<number>();
    let observedDistMetersSplit = 0;
    let inferredDistMetersSplit = 0;
    for (const s of segsForSplit) {
      if (seenSplit.has(s.segmentIndex)) continue;
      seenSplit.add(s.segmentIndex);
      if (s.status === 'COMPLETED' && (s.distanceMeters ?? 0) > 0) {
        if (s.isInferredAccess || s.modeEvidence === 'INFERRED_LAST_MILE') {
          inferredDistMetersSplit += Math.round(s.distanceMeters || 0);
        } else {
          observedDistMetersSplit += Math.round(s.distanceMeters || 0);
        }
      }
    }
    const observedKmSplit: number | '' =
      isValid && oneWayKm !== null
        ? observedDistMetersSplit > 0
          ? metersToKm2Decimals(observedDistMetersSplit) ?? oneWayKm
          : oneWayKm
        : '';
    const inferredKmSplit: number | '' =
      isValid && oneWayKm !== null
        ? inferredDistMetersSplit > 0
          ? metersToKm2Decimals(inferredDistMetersSplit) ?? 0
          : 0
        : '';
    const estimationLabel =
      result?.routeEstimationLabels?.join(', ') ||
      [
        ...(row.geoResolution.isProxy ? ['PROXY_ESTIMATE'] : []),
        ...(inferredDistMetersSplit > 0 ? ['INFERRED_LAST_MILE'] : []),
      ].join(', ') ||
      (isValid ? 'DIRECT_NETWORK' : '');

    if (!isValid) {
      if (result?.status === 'SIMULASI_BUKAN_HASIL_VALID' || result?.source === 'DRY_RUN_MOCK') {
        qualityStatus = 'SIMULASI_TIDAK_VALID';
      } else if (group && !group.isEligibleForApi) {
        qualityStatus = 'PERLU_REVIEW';
      } else {
        qualityStatus = result?.status || 'BELUM_DIHITUNG';
      }
    } else {
      if (!row.modePlan.isMultimodal) {
        const approved = getValidApprovedFactor(primaryModeId, approvedFactors);
        if (approved && oneWayKm !== null) {
          factorVal = approved.factorKgCo2ePerPkm;
          factorSource = approved.sourceCitation;
          factorUnit = approved.unit;
          emissionPerTrip = round4(oneWayKm * approved.factorKgCo2ePerPkm);
          observedEmissionVal = emissionPerTrip;
          inferredEmissionVal = 0;
          totalTripEmission += emissionPerTrip;
          respondentsWithCalculatedEmission++;
          qualityStatus =
            result!.status === 'BERHASIL_DENGAN_PROKSI' ? 'VALID_PROKSI' : 'VALID';
        } else {
          qualityStatus = 'FAKTOR_BELUM_DITETAPKAN';
        }
      } else {
        // Multimodal: sum emission strictly ONCE per unique segmentIndex using each segment's own mode factor
        // (feeder motor uses motor factor; KRL uses KRL factor; inferred last-mile tracked separately!)
        const segs = result?.segments || [];
        const seenSegIndices = new Set<number>();
        let allSegsHaveFactor = segs.length > 0;
        let sumEmission = 0;
        let sumObservedEmission = 0;
        let sumInferredEmission = 0;
        const usedSources = new Set<string>();

        for (const seg of segs) {
          if (seenSegIndices.has(seg.segmentIndex)) {
            continue;
          }
          seenSegIndices.add(seg.segmentIndex);
          const segKm = metersToKm2Decimals(seg.distanceMeters);
          const approved = getValidApprovedFactor(seg.canonicalModeId, approvedFactors);
          if (segKm === null || !approved) {
            allSegsHaveFactor = false;
            break;
          }
          const segEm = segKm * approved.factorKgCo2ePerPkm;
          sumEmission += segEm;
          if (seg.isInferredAccess || seg.modeEvidence === 'INFERRED_LAST_MILE') {
            sumInferredEmission += segEm;
          } else {
            sumObservedEmission += segEm;
          }
          usedSources.add(approved.sourceCitation);
        }

        if (allSegsHaveFactor && oneWayKm !== null && oneWayKm > 0) {
          emissionPerTrip = round4(sumEmission);
          observedEmissionVal = round4(sumObservedEmission);
          inferredEmissionVal = round4(sumInferredEmission);
          factorVal = round4(sumEmission / oneWayKm);
          factorSource = Array.from(usedSources).join('; ');
          factorUnit = 'kgCO2e/pkm (tertimbang segmen)';
          totalTripEmission += emissionPerTrip;
          respondentsWithCalculatedEmission++;
          qualityStatus =
            result!.status === 'BERHASIL_DENGAN_PROKSI' ? 'VALID_PROKSI' : 'VALID';
        } else {
          qualityStatus = 'FAKTOR_BELUM_DITETAPKAN';
        }
      }
    }

    const weeklyFreq = parseWeeklyFrequency(row.weeklyFrequencyRaw);
    const weeklyEmission: number | '' =
      weeklyFreq !== null && typeof emissionPerTrip === 'number'
        ? round4(emissionPerTrip * weeklyFreq)
        : '';

    respondentAoa.push([
      anonId,
      scrubSensitiveText(buildConciseOrigin(row)),
      scrubSensitiveText(destinationLabel),
      scrubSensitiveText(modaUtamaLabel),
      kategoriModaUtamaLabel,
      scrubSensitiveText(accessModeLabel),
      scrubSensitiveText(transferModeLabel),
      scrubSensitiveText(egressModeLabel),
      polaPerjalanan,
      scrubSensitiveText(urutanModa),
      oneWayKm !== null ? oneWayKm : '',
      roundTripKm,
      factorVal,
      scrubSensitiveText(factorSource),
      scrubSensitiveText(factorUnit),
      emissionPerTrip,
      weeklyFreq !== null ? weeklyFreq : '',
      weeklyEmission,
      qualityStatus,
      observedKmSplit,
      inferredKmSplit,
      observedEmissionVal,
      inferredEmissionVal,
      estimationLabel,
    ]);

    // Sheet 3: DETAIL_SEGMEN (only real valid segments; never synthetic, never double-counted!)
    if (isValid && result && result.segments.length > 0) {
      const emittedSegIndices = new Set<number>();
      for (const seg of result.segments) {
        if (emittedSegIndices.has(seg.segmentIndex)) continue;
        emittedSegIndices.add(seg.segmentIndex);

        const segKm = metersToKm2Decimals(seg.distanceMeters);
        const approved = getValidApprovedFactor(seg.canonicalModeId, approvedFactors);
        const segFactor: number | '' = approved ? approved.factorKgCo2ePerPkm : '';
        const segEmission: number | '' =
          approved && segKm !== null ? round4(segKm * approved.factorKgCo2ePerPkm) : '';
        const planSeg = modePlan.segments.find((s) => s.segmentIndex === seg.segmentIndex);
        const segRole = seg.segmentRole ?? planSeg?.segmentRole ?? null;
        const segCategory =
          seg.serviceCategory ??
          planSeg?.serviceCategory ??
          getServiceCategoryForMode(seg.canonicalModeId);

        const isInferredSeg = Boolean(seg.isInferredAccess) || seg.modeEvidence === 'INFERRED_LAST_MILE';
        segmentAoa.push([
          anonId,
          seg.segmentIndex,
          scrubSensitiveText(seg.serviceNameObserved || MODE_LABELS[seg.canonicalModeId] || seg.canonicalModeId),
          formatSegmentRoleLabel(segRole),
          segCategory,
          scrubSensitiveText(seg.originLabel),
          scrubSensitiveText(seg.destinationLabel),
          segKm !== null ? segKm : '',
          segFactor,
          segEmission,
          approved ? seg.status : 'FAKTOR_BELUM_DITETAPKAN',
          seg.modeEvidence || (isInferredSeg ? 'INFERRED_LAST_MILE' : 'REPORTED'),
          isInferredSeg ? 'YA' : 'TIDAK',
        ]);
      }
    }
  }

  // Sheet 4: FAKTOR_EMISI
  const faktorHeaders = [
    'Kode_Moda',
    'Nama_Moda',
    'Faktor_Emisi_kgCO2e_per_pkm',
    'Satuan',
    'Sumber_Referensi',
    'Tahun_Publikasi',
    'Status_Persetujuan',
    'Catatan',
  ];
  const faktorAoa: Array<Array<string | number>> = [faktorHeaders];
  const sortedModes = Array.from(observedModeIds).sort();
  let anyApprovedFactor = false;

  for (const modeId of sortedModes) {
    const approved = getValidApprovedFactor(modeId, approvedFactors);
    if (approved) {
      anyApprovedFactor = true;
      faktorAoa.push([
        modeId,
        approved.modeName || MODE_LABELS[modeId] || modeId,
        approved.factorKgCo2ePerPkm,
        approved.unit,
        approved.sourceCitation,
        approved.publicationYear,
        `DISETUJUI (${approved.approvedBy || 'Peneliti'})`,
        approved.notes || '',
      ]);
    } else {
      faktorAoa.push([
        modeId,
        MODE_LABELS[modeId] || modeId,
        '',
        'kgCO2e/pkm',
        '',
        '',
        'FAKTOR_BELUM_DITETAPKAN',
        'Faktor emisi tidak dikarang otomatis; masukkan faktor resmi beserta sumber pustaka untuk menghitung emisi.',
      ]);
    }
  }

  // Sheet 1: RINGKASAN
  const totalRespondents = emittedRespondentIds.size;
  const avgOneWayKm = validRespondents > 0 ? round2(totalOneWayKm / validRespondents) : '';
  const emissionFactorStatus =
    anyApprovedFactor && respondentsWithCalculatedEmission > 0
      ? 'TERSEDIA_SEBAGIAN_ATAU_PENUH'
      : 'FAKTOR_BELUM_DITETAPKAN';

  const ringkasanAoa: Array<Array<string | number>> = [
    ['Indikator', 'Nilai', 'Catatan'],
    ['Dataset_ID', datasetId, 'Identitas dataset penelitian'],
    ['Tanggal_Ekspor', exportedAtIso.slice(0, 10), 'Tanggal pembuatan workbook final'],
    ['Tujuan_Perjalanan', destinationLabel, 'Lokasi kampus / tujuan utama'],
    ['Total_Responden', totalRespondents, 'Seluruh responden unik (tanpa duplikasi)'],
    ['Responden_Jarak_Valid', validRespondents, 'Memiliki jarak tempuh jaringan valid (bukan simulasi)'],
    [
      'Responden_Review_atau_Belum_Valid',
      reviewOrIncompleteRespondents,
      'Jarak dikosongkan karena belum dihitung, simulasi, atau perlu review',
    ],
    ['Total_Jarak_Satu_Arah_Valid_km', round2(totalOneWayKm), 'Akumulasi hanya dari responden berjarak valid'],
    ['Rata_Rata_Jarak_Satu_Arah_km', avgOneWayKm, 'Rata-rata jarak satu arah valid'],
    [
      'Status_Faktor_Emisi',
      emissionFactorStatus,
      emissionFactorStatus === 'FAKTOR_BELUM_DITETAPKAN'
        ? 'Emisi sengaja dikosongkan sampai faktor emisi bersumber resmi ditetapkan peneliti'
        : `${respondentsWithCalculatedEmission} responden memiliki perhitungan emisi berbasis faktor bersumber resmi`,
    ],
    [
      'Total_Emisi_Satu_Arah_kgCO2e',
      respondentsWithCalculatedEmission > 0 ? round4(totalTripEmission) : '',
      respondentsWithCalculatedEmission > 0
        ? 'Dihitung hanya untuk responden dengan jarak valid dan faktor emisi resmi'
        : 'Kosong (FAKTOR_BELUM_DITETAPKAN)',
    ],
    [
      'Kebijakan_Jarak_Pulang_Pergi',
      allowSymmetricRoundTrip ? '2x_SIMETRIS_DIIZINKAN' : 'DIKOSONGKAN_TANPA_ASUMSI_PP',
      allowSymmetricRoundTrip
        ? 'Dihitung 2x jarak satu arah sesuai izin metodologi'
        : 'Tidak mengasumsikan jarak pulang sama dengan berangkat',
    ],
  ];

  const wb = XLSX.utils.book_new();
  const wsRingkasan = XLSX.utils.aoa_to_sheet(ringkasanAoa);
  const wsResponden = XLSX.utils.aoa_to_sheet(respondentAoa);
  const wsSegmen = XLSX.utils.aoa_to_sheet(segmentAoa);
  const wsFaktor = XLSX.utils.aoa_to_sheet(faktorAoa);

  const km2Cols = new Set([
    'Jarak_Satu_Arah_km',
    'Jarak_Pulang_Pergi_km',
    'Jarak_Segmen_km',
    'Jarak_Moda_Dilaporkan_km',
    'Jarak_Akses_Inferred_km',
  ]);
  const em4Cols = new Set([
    'Faktor_Emisi_kgCO2e_per_pkm',
    'Emisi_Per_Perjalanan_kgCO2e',
    'Emisi_Mingguan_kgCO2e',
    'Faktor_Emisi_Segmen',
    'Emisi_Segmen_kgCO2e',
    'Emisi_Moda_Dilaporkan_kgCO2e',
    'Emisi_Akses_Inferred_kgCO2e',
  ]);

  styleResearchSheet(wsRingkasan, ringkasanAoa, new Set(), new Set());
  styleResearchSheet(wsResponden, respondentAoa, km2Cols, em4Cols);
  styleResearchSheet(wsSegmen, segmentAoa, km2Cols, em4Cols);
  styleResearchSheet(wsFaktor, faktorAoa, new Set(), em4Cols);

  XLSX.utils.book_append_sheet(wb, wsRingkasan, 'RINGKASAN');
  XLSX.utils.book_append_sheet(wb, wsResponden, 'HASIL_RESPONDEN');
  XLSX.utils.book_append_sheet(wb, wsSegmen, 'DETAIL_SEGMEN');
  XLSX.utils.book_append_sheet(wb, wsFaktor, 'FAKTOR_EMISI');

  const outArr = XLSX.write(wb, {type: 'array', bookType: 'xlsx'}) as ArrayBuffer;
  const buffer = new Uint8Array(outArr);

  const datePart = exportedAtIso.slice(0, 10).replace(/-/g, '');
  const safeId = datasetId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 32) || 'TRISAKTI';
  const fileName = `TRISAKTI_ROUTE_LAB_HASIL_EMISI_KARBON_${safeId}_${datePart}.xlsx`;

  return {
    fileName,
    workbook: wb,
    buffer,
    summary: {
      totalRespondents,
      validRespondents,
      reviewOrIncompleteRespondents,
      totalOneWayKm: round2(totalOneWayKm),
      respondentsWithCalculatedEmission,
      emissionFactorStatus,
    },
  };
}
