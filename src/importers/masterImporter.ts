import Papa from 'papaparse';
import * as XLSX from 'xlsx';
import type {
  ColumnMappingConfidence,
  DataQualitySummary,
  DetectedSheetCandidate,
  LogicalColumnRole,
  NormalizedRespondentRow,
  WorkbookImportMetadata,
} from '../domain/types';
import {resolveGeographicOrigin} from '../intelligence/geographicIntelligence';
import {parseRespondentModePlan} from '../intelligence/modeParser';

/**
 * Aliases for automatic column mapping across varied Master Excel / CSV schemas (Chunk 02 §3).
 */
const COLUMN_ALIASES: Record<LogicalColumnRole, string[]> = {
  respondentId: [
    'id_master',
    'id master',
    'id_responden',
    'id responden',
    'respondent_id',
    'respondent id',
    'no_responden',
    'no responden',
    'kode_responden',
    'kode responden',
    'id',
  ],
  originRaw: [
    'lokasi_asal_mentah',
    'lokasi asal mentah',
    'alamat_asal',
    'alamat asal',
    'lokasi_asal',
    'lokasi asal',
    'asal_perjalanan',
    'asal perjalanan',
    'domisili',
    'alamat_domisili',
    'alamat domisili',
    'alamat',
    'origin',
    'titik_asal',
    'titik asal',
  ],
  subdistrict: [
    'kecamatan_teridentifikasi',
    'kecamatan teridentifikasi',
    'kecamatan',
    'kec',
    'subdistrict',
    'distrik',
    'kelurahan_kecamatan',
  ],
  cityRegency: [
    'kota_kabupaten_teridentifikasi',
    'kota kabupaten teridentifikasi',
    'kota_kabupaten',
    'kota kabupaten',
    'kota/kabupaten',
    'kota_kab',
    'kota/kab',
    'kota',
    'kabupaten',
    'wilayah',
    'city',
  ],
  modePrimary: [
    'moda_utama_terstandar',
    'moda utama terstandar',
    'moda_utama',
    'moda utama',
    'moda_transportasi',
    'moda transportasi',
    'jenis_moda',
    'jenis moda',
    'transportasi_utama',
    'mode',
    'moda',
  ],
  modeOutbound1: [
    'moda_detail_pergi_1',
    'moda detail pergi 1',
    'moda_pergi_1',
    'moda pergi 1',
    'moda_pergi',
    'moda pergi',
    'moda_berangkat_1',
    'moda berangkat 1',
    'moda_berangkat',
    'moda berangkat',
    'kendaraan_pergi_1',
    'kendaraan pergi 1',
  ],
  modeOutboundTransit: [
    'moda_transit_pergi_2_sd_5',
    'moda transit pergi 2 sd 5',
    'moda_transit_pergi',
    'moda transit pergi',
    'moda_transit',
    'moda transit',
    'moda_pergi_2',
    'moda pergi 2',
    'moda_lanjutan_pergi',
    'moda lanjutan pergi',
    'transit_pergi',
  ],
  modeReturnIgnored: [
    'moda_detail_pulang_1',
    'moda detail pulang 1',
    'moda_pulang_1',
    'moda pulang 1',
    'moda_pulang',
    'moda pulang',
    'moda_kembali',
    'moda kembali',
    'return_mode',
  ],
  energyCategory: [
    'kategori_energi_kendaraan',
    'kategori energi kendaraan',
    'bahan_bakar',
    'bahan bakar',
    'energi_kendaraan',
    'jenis_bbm',
  ],
  weeklyFrequency: [
    'frekuensi_hari_per_minggu_est',
    'frekuensi hari per minggu est',
    'frekuensi_per_minggu',
    'frekuensi per minggu',
    'frekuensi_mingguan',
    'frekuensi',
    'hari_ke_kampus',
  ],
};

const PII_HEADER_PATTERNS = [
  /\bnama\b/i,
  /\bfull[\s_]?name\b/i,
  /\bemail\b/i,
  /\be-mail\b/i,
  /\bnim\b/i,
  /\bnik\b/i,
  /\bnip\b/i,
  /\bno[\s_.]?(hp|wa|telp|telepon|handphone)\b/i,
  /\bphone\b/i,
  /\bwhatsapp\b/i,
  /\binstagram\b/i,
];

const NON_DATA_SHEET_NAMES = new Set([
  'petunjuk',
  'panduan',
  'readme',
  'read_me',
  'ringkasan',
  'summary',
  'kamus',
  'dictionary',
  'metadata',
  'notes',
  'catatan',
]);

function normalizeHeaderToken(header: string): string {
  return (header || '')
    .normalize('NFKC')
    .replace(/\uFEFF/g, '')
    .toLowerCase()
    .replace(/[\r\n]+/g, ' ')
    .replace(/[^a-z0-9/]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function cleanCellValue(val: unknown): string {
  if (val === null || val === undefined) return '';
  const str = String(val)
    .normalize('NFKC')
    .replace(/\uFEFF/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
  if (str === '#N/A' || str === '#REF!' || str === '#VALUE!' || str === '#DIV/0!') {
    return '';
  }
  return str;
}

export function isPiiColumnName(header: string): boolean {
  const clean = (header || '').replace(/[_-]+/g, ' ').trim();
  if (!clean) return false;
  return PII_HEADER_PATTERNS.some((re) => re.test(clean));
}

function computeFastHash(input: string): string {
  let h1 = 0xdeadbeef ^ input.length;
  let h2 = 0x41c6ce57 ^ input.length;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (
    (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0')
  );
}

/**
 * Auto-maps headers to logical column roles with confidence scores.
 * Explicitly separates outbound mode columns from return mode columns.
 */
export function detectColumnMappings(headers: string[]): {
  mappings: Record<LogicalColumnRole, ColumnMappingConfidence>;
  additionalOutboundModeColumns: string[];
  piiColumnsDetected: string[];
} {
  const usedHeaders = new Set<string>();
  const mappings = {} as Record<LogicalColumnRole, ColumnMappingConfidence>;

  const roles: LogicalColumnRole[] = [
    'respondentId',
    'originRaw',
    'subdistrict',
    'cityRegency',
    'modeOutbound1',
    'modeOutboundTransit',
    'modeReturnIgnored',
    'modePrimary',
    'energyCategory',
    'weeklyFrequency',
  ];

  const normalizedHeaders = headers.map((h) => ({
    raw: h,
    norm: normalizeHeaderToken(h),
    spaceNorm: normalizeHeaderToken(h).replace(/_/g, ' '),
  }));

  for (const role of roles) {
    const aliases = COLUMN_ALIASES[role];
    let best: {raw: string; confidence: 'HIGH' | 'MEDIUM' | 'LOW'; alias: string} | null = null;

    for (const h of normalizedHeaders) {
      if (!h.raw || usedHeaders.has(h.raw)) continue;

      // Guard: never let a "pulang" column match outbound mode roles
      if (
        (role === 'modePrimary' || role === 'modeOutbound1' || role === 'modeOutboundTransit') &&
        (h.spaceNorm.includes('pulang') || h.spaceNorm.includes('kembali') || h.spaceNorm.includes('return'))
      ) {
        continue;
      }

      // Exact alias match -> HIGH confidence
      for (const alias of aliases) {
        const aliasNorm = normalizeHeaderToken(alias);
        if (h.norm === aliasNorm) {
          best = {raw: h.raw, confidence: 'HIGH', alias};
          break;
        }
      }
      if (best?.confidence === 'HIGH') break;

      // Partial/contains alias match -> MEDIUM confidence
      for (const alias of aliases) {
        const aliasNorm = normalizeHeaderToken(alias);
        if (
          aliasNorm.length >= 4 &&
          (h.norm.includes(aliasNorm) || aliasNorm.includes(h.norm))
        ) {
          if (!best || best.confidence === 'LOW') {
            best = {raw: h.raw, confidence: 'MEDIUM', alias};
          }
        }
      }
    }

    if (best) {
      usedHeaders.add(best.raw);
      mappings[role] = {
        role,
        columnName: best.raw,
        confidence: best.confidence,
        matchedAlias: best.alias,
        reason:
          best.confidence === 'HIGH'
            ? `Cocok persis dengan alias resmi "${best.alias}".`
            : `Cocok parsial dengan pola kolom "${best.alias}".`,
      };
    } else {
      mappings[role] = {
        role,
        columnName: null,
        confidence: 'NONE',
        reason: 'Tidak terdeteksi otomatis pada header.',
      };
    }
  }

  // Detect ONLY genuine extra sequential outbound leg columns (e.g., Moda_Pergi_2, Moda_Pergi_3, Moda_Pergi_4, Moda_Pergi_5).
  // NEVER include leg-1 normalized copies like `Moda_Pergi_1_Dipakai`, `Pola_Moda_Terekam`, or `Moda_Utama`!
  const additionalOutboundModeColumns: string[] = [];
  for (const h of normalizedHeaders) {
    if (!h.raw || usedHeaders.has(h.raw)) continue;
    const isLeg1OrSummaryCopy =
      /\bpergi[\s_]?1\b/.test(h.spaceNorm) ||
      h.spaceNorm.includes('dipakai') ||
      h.spaceNorm.includes('pola') ||
      h.spaceNorm.includes('terekam') ||
      h.spaceNorm.includes('terstandar') ||
      h.spaceNorm.includes('utama');
    if (isLeg1OrSummaryCopy) continue;

    const isSequentialLeg2Plus =
      /\b(pergi|berangkat|transit|lanjutan|segmen)[\s_]?[2-5]\b/.test(h.spaceNorm) ||
      (h.spaceNorm.includes('lanjutan') && h.spaceNorm.includes('pergi'));

    if (
      isSequentialLeg2Plus &&
      (h.spaceNorm.includes('moda') || h.spaceNorm.includes('kendaraan') || h.spaceNorm.includes('transit')) &&
      !h.spaceNorm.includes('pulang') &&
      !h.spaceNorm.includes('kembali')
    ) {
      additionalOutboundModeColumns.push(h.raw);
    }
  }

  const piiColumnsDetected = headers.filter((h) => isPiiColumnName(h));

  return {mappings, additionalOutboundModeColumns, piiColumnsDetected};
}

/**
 * Scans rows 1..50 (0..49) of a 2D sheet matrix to locate the best real header row
 * (handles title banners, blank rows, or notes above the actual header table).
 */
function findHeaderRowInMatrix(matrix: unknown[][]): {
  headerRowIndex: number;
  headers: string[];
  score: number;
} {
  const maxScan = Math.min(50, matrix.length);
  let bestRowIdx = 0;
  let bestHeaders: string[] = [];
  let bestScore = -1;

  for (let r = 0; r < maxScan; r++) {
    const row = matrix[r] || [];
    const cells = row.map((c) => cleanCellValue(c));
    const nonEmpty = cells.filter(Boolean);
    if (nonEmpty.length < 2) continue;

    // Deduplicate headers while keeping exact names for unique columns
    const seen = new Map<string, number>();
    const headers = cells.map((c, idx) => {
      const base = c || `Kolom_${idx + 1}`;
      const count = seen.get(base) || 0;
      seen.set(base, count + 1);
      return count === 0 ? base : `${base}_${count + 1}`;
    });

    const {mappings} = detectColumnMappings(headers);
    let score = 0;
    const roleWeights: Record<LogicalColumnRole, number> = {
      respondentId: 12,
      originRaw: 16,
      subdistrict: 14,
      cityRegency: 14,
      modePrimary: 16,
      modeOutbound1: 18,
      modeOutboundTransit: 10,
      modeReturnIgnored: 4,
      energyCategory: 3,
      weeklyFrequency: 3,
    };

    for (const [role, conf] of Object.entries(mappings) as Array<
      [LogicalColumnRole, ColumnMappingConfidence]
    >) {
      if (conf.confidence === 'HIGH') score += roleWeights[role];
      else if (conf.confidence === 'MEDIUM') score += roleWeights[role] * 0.6;
    }

    // Bonus for having actual data rows below this header row
    const rowsBelow = matrix
      .slice(r + 1, Math.min(matrix.length, r + 11))
      .filter((dr) => (dr || []).some((cell) => cleanCellValue(cell) !== '')).length;
    score += Math.min(10, rowsBelow);

    if (score > bestScore) {
      bestScore = score;
      bestRowIdx = r;
      bestHeaders = headers;
    }
  }

  return {headerRowIndex: bestRowIdx, headers: bestHeaders, score: bestScore};
}

function matrixToRawRows(
  matrix: unknown[][],
  headerRowIndex: number,
  headers: string[]
): Array<{sourceRowNumber: number; rawCells: Record<string, string>}> {
  const rows: Array<{sourceRowNumber: number; rawCells: Record<string, string>}> = [];
  for (let r = headerRowIndex + 1; r < matrix.length; r++) {
    const arr = matrix[r] || [];
    const rawCells: Record<string, string> = {};
    let hasAnyValue = false;
    for (let c = 0; c < headers.length; c++) {
      const val = cleanCellValue(arr[c]);
      rawCells[headers[c]] = val;
      if (val) hasAnyValue = true;
    }
    if (hasAnyValue) {
      rows.push({sourceRowNumber: r + 1, rawCells});
    }
  }
  return rows;
}

export interface ParsedWorkbookBundle {
  metadata: WorkbookImportMetadata;
  rows: NormalizedRespondentRow[];
  /** Preserved raw workbook sheets for faithful round-trip Excel export */
  rawMatricesBySheet: Record<string, unknown[][]>;
}

export interface ParseMasterOptions {
  fileName: string;
  fileSizeBytes: number;
  selectedSheetOverride?: string;
  columnMappingOverrides?: Partial<Record<LogicalColumnRole, string | null>>;
}

/**
 * Builds NormalizedRespondentRow[] from a chosen sheet & column mapping.
 * Never mutates rawCells; strips PII from routing inputs; ignores return mode.
 */
export function normalizeSheetRows(params: {
  matrix: unknown[][];
  headerRowIndex: number;
  headers: string[];
  columnMappings: Record<LogicalColumnRole, ColumnMappingConfidence>;
  additionalOutboundModeColumns: string[];
}): {
  rows: NormalizedRespondentRow[];
  dataQualitySummary: DataQualitySummary;
} {
  const rawRecords = matrixToRawRows(
    params.matrix,
    params.headerRowIndex,
    params.headers
  );

  const idCol = params.columnMappings.respondentId.columnName;
  const originCol = params.columnMappings.originRaw.columnName;
  const subCol = params.columnMappings.subdistrict.columnName;
  const cityCol = params.columnMappings.cityRegency.columnName;
  const modePrimCol = params.columnMappings.modePrimary.columnName;
  const modeOut1Col = params.columnMappings.modeOutbound1.columnName;
  const modeTransitCol = params.columnMappings.modeOutboundTransit.columnName;
  const modeRetCol = params.columnMappings.modeReturnIgnored.columnName;
  const energyCol = params.columnMappings.energyCategory.columnName;
  const freqCol = params.columnMappings.weeklyFrequency.columnName;

  const seenIds = new Map<string, number>();
  let generatedIdCount = 0;
  let duplicateIdCount = 0;
  let emptyOriginCount = 0;
  let genericOriginCount = 0;
  let emptyModeCount = 0;
  let modeConflictCount = 0;

  const rows: NormalizedRespondentRow[] = rawRecords.map((rec, idx) => {
    const rawId = idCol ? (rec.rawCells[idCol] || '').trim() : '';
    const idWasGenerated = !rawId;
    const respondentId = rawId || `ROW-${String(idx + 1).padStart(6, '0')}`;
    if (idWasGenerated) generatedIdCount++;

    const prevCount = seenIds.get(respondentId) || 0;
    seenIds.set(respondentId, prevCount + 1);
    const hasDuplicateId = prevCount > 0;
    if (hasDuplicateId) duplicateIdCount++;

    const originRaw = originCol ? rec.rawCells[originCol] || '' : '';
    const subdistrictRaw = subCol ? rec.rawCells[subCol] || '' : '';
    const cityRegencyRaw = cityCol ? rec.rawCells[cityCol] || '' : '';
    const modePrimaryRaw = modePrimCol ? rec.rawCells[modePrimCol] || '' : '';
    const modeOutbound1Raw = modeOut1Col ? rec.rawCells[modeOut1Col] || '' : '';
    const modeOutboundTransitRaw = modeTransitCol ? rec.rawCells[modeTransitCol] || '' : '';
    const modeReturnIgnoredRaw = modeRetCol ? rec.rawCells[modeRetCol] || '' : '';
    const energyCategoryRaw = energyCol ? rec.rawCells[energyCol] || '' : '';
    const weeklyFrequencyRaw = freqCol ? rec.rawCells[freqCol] || '' : '';

    const modeOutboundExtraColumns = params.additionalOutboundModeColumns
      .map((c) => rec.rawCells[c] || '')
      .filter(Boolean);

    const geoResolution = resolveGeographicOrigin({
      originRaw,
      subdistrictRaw,
      cityRegencyRaw,
    });

    if (!originRaw && !subdistrictRaw && !cityRegencyRaw) {
      emptyOriginCount++;
    } else if (geoResolution.isBlockedPlaceholder) {
      genericOriginCount++;
    }

    const modePlan = parseRespondentModePlan({
      modePrimaryRaw,
      modeOutbound1Raw,
      modeOutboundTransitRaw,
      modeOutboundExtraColumns,
      modeReturnIgnoredRaw,
      kecamatan: geoResolution.kecamatan,
      kotaKabupaten: geoResolution.kotaKabupaten,
    });

    if (!modePlan.modeRaw) emptyModeCount++;
    if (modePlan.hasColumnConflict) modeConflictCount++;

    return {
      rowIndex: idx,
      sourceRowNumber: rec.sourceRowNumber,
      respondentId,
      idWasGenerated,
      hasDuplicateId,
      rawCells: {...rec.rawCells},
      originRaw,
      subdistrictRaw,
      cityRegencyRaw,
      modePrimaryRaw,
      modeOutbound1Raw,
      modeOutboundTransitRaw,
      modeOutboundExtraColumns,
      modeReturnIgnoredRaw,
      energyCategoryRaw,
      weeklyFrequencyRaw,
      modePlan,
      geoResolution,
      routeGroupId: '',
      routeFingerprint: '',
    };
  });

  const warnings: string[] = [];
  if (generatedIdCount > 0) {
    warnings.push(
      `${generatedIdCount} baris tidak memiliki ID responden; dibuatkan ID stabil ROW-000001 dst.`
    );
  }
  if (duplicateIdCount > 0) {
    warnings.push(
      `Terdeteksi ${duplicateIdCount} ID responden duplikat; pemetaan hasil tetap dikunci per urutan baris asli.`
    );
  }
  if (emptyOriginCount + genericOriginCount > 0) {
    warnings.push(
      `${emptyOriginCount + genericOriginCount} baris memiliki lokasi kosong/generik ("Rumah"/"Kec") dan tidak akan dikirim ke API.`
    );
  }
  if (emptyModeCount > 0) {
    warnings.push(`${emptyModeCount} baris memiliki kolom moda pergi kosong.`);
  }
  if (modeConflictCount > 0) {
    warnings.push(
      `${modeConflictCount} baris memiliki perbedaan antara Moda_Utama dan Moda_Detail_Pergi_1 (diprioritaskan detail pergi + dicatat).`
    );
  }

  return {
    rows,
    dataQualitySummary: {
      totalDataRows: rows.length,
      generatedIdCount,
      duplicateIdCount,
      emptyOriginCount,
      genericOriginCount,
      emptyModeCount,
      modeConflictCount,
      warnings,
    },
  };
}

/**
 * Parses an uploaded Excel (.xlsx/.xls) or CSV (.csv) buffer into a clean
 * ParsedWorkbookBundle without making any network/API requests.
 */
export function parseMasterWorkbookBuffer(
  buffer: ArrayBuffer | Uint8Array | string,
  options: ParseMasterOptions
): ParsedWorkbookBundle {
  const extMatch = options.fileName.toLowerCase().match(/\.(xlsx|xls|csv)$/);
  const ext = (extMatch?.[1] as 'xlsx' | 'xls' | 'csv') || 'xlsx';
  const rawMatricesBySheet: Record<string, unknown[][]> = {};
  let sheetNames: string[] = [];
  let hasMacrosOrComplexFeaturesWarning: string | null = null;

  if (ext === 'csv') {
    const csvText =
      typeof buffer === 'string'
        ? buffer
        : new TextDecoder('utf-8').decode(
            buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)
          );
    const cleanedCsv = csvText.replace(/^\uFEFF/, '');
    const parsed = Papa.parse<string[]>(cleanedCsv, {
      header: false,
      skipEmptyLines: false,
    });
    const sheetName = options.fileName.replace(/\.csv$/i, '') || 'Master_Data';
    sheetNames = [sheetName];
    rawMatricesBySheet[sheetName] = (parsed.data || []) as unknown[][];
  } else {
    const data =
      typeof buffer === 'string'
        ? buffer
        : buffer instanceof Uint8Array
          ? buffer
          : new Uint8Array(buffer);
    const wb = XLSX.read(data, {
      type: typeof buffer === 'string' ? 'string' : 'array',
      cellFormula: false,
      cellDates: true,
    });
    if (wb.vbaraw) {
      hasMacrosOrComplexFeaturesWarning =
        'File sumber mengandung macro VBA; workbook hasil akan diekspor sebagai .xlsx aman tanpa macro.';
    }
    sheetNames = wb.SheetNames || [];
    for (const sName of sheetNames) {
      const ws = wb.Sheets[sName];
      const matrix = XLSX.utils.sheet_to_json<unknown[]>(ws, {
        header: 1,
        defval: '',
        blankrows: true,
        raw: false,
      });
      rawMatricesBySheet[sName] = matrix;
    }
  }

  if (sheetNames.length === 0) {
    throw new Error('File tidak memiliki sheet yang dapat dibaca.');
  }

  // Evaluate every sheet as a potential master data candidate
  const sheetCandidates: DetectedSheetCandidate[] = sheetNames.map((sheetName) => {
    const matrix = rawMatricesBySheet[sheetName] || [];
    const {headerRowIndex, headers, score: headerScore} = findHeaderRowInMatrix(matrix);
    const {mappings, additionalOutboundModeColumns, piiColumnsDetected} =
      detectColumnMappings(headers);
    const rawRows = matrixToRawRows(matrix, headerRowIndex, headers);
    const previewRows = rawRows.slice(0, 10).map((r) => r.rawCells);

    let adjustedScore = headerScore;
    const lowerName = sheetName.trim().toLowerCase();
    if (NON_DATA_SHEET_NAMES.has(lowerName)) {
      adjustedScore -= 40;
    }
    if (lowerName.includes('master') || lowerName.includes('gabungan') || lowerName.includes('responden') || lowerName.includes('data')) {
      adjustedScore += 15;
    }
    if (rawRows.length === 0) {
      adjustedScore -= 30;
    } else {
      adjustedScore += Math.min(20, Math.log10(rawRows.length + 1) * 8);
    }

    return {
      sheetName,
      headerRowIndex,
      headers,
      dataRowCount: rawRows.length,
      score: Math.round(adjustedScore * 10) / 10,
      columnMappings: mappings,
      additionalOutboundModeColumns,
      piiColumnsDetected,
      previewRows,
    };
  });

  sheetCandidates.sort((a, b) => b.score - a.score);

  const top = sheetCandidates[0];
  const second = sheetCandidates[1];
  const hasAmbiguousSheetChoice =
    Boolean(second) &&
    second.dataRowCount > 0 &&
    top.score - second.score <= 12 &&
    second.score >= 25;

  const chosen =
    (options.selectedSheetOverride &&
      sheetCandidates.find((s) => s.sheetName === options.selectedSheetOverride)) ||
    top;

  // Apply any user manual column mapping overrides
  const finalMappings: Record<LogicalColumnRole, ColumnMappingConfidence> = {
    ...chosen.columnMappings,
  };
  if (options.columnMappingOverrides) {
    for (const [roleKey, colName] of Object.entries(options.columnMappingOverrides) as Array<
      [LogicalColumnRole, string | null | undefined]
    >) {
      if (colName !== undefined) {
        finalMappings[roleKey] = {
          role: roleKey,
          columnName: colName,
          confidence: colName ? 'HIGH' : 'NONE',
          reason: colName
            ? 'Dipilih secara manual oleh peneliti.'
            : 'Dikosongkan oleh peneliti.',
        };
      }
    }
  }

  const chosenMatrix = rawMatricesBySheet[chosen.sheetName] || [];
  const {rows, dataQualitySummary} = normalizeSheetRows({
    matrix: chosenMatrix,
    headerRowIndex: chosen.headerRowIndex,
    headers: chosen.headers,
    columnMappings: finalMappings,
    additionalOutboundModeColumns: chosen.additionalOutboundModeColumns,
  });

  const fingerprintSeed = JSON.stringify({
    sheet: chosen.sheetName,
    headers: chosen.headers,
    rowCount: rows.length,
    firstId: rows[0]?.respondentId || '',
    lastId: rows[rows.length - 1]?.respondentId || '',
    sampleOrigins: rows.slice(0, 5).map((r) => `${r.originRaw}|${r.subdistrictRaw}|${r.cityRegencyRaw}`),
  });
  const datasetFingerprint = `ds_${computeFastHash(fingerprintSeed)}`;

  const metadata: WorkbookImportMetadata = {
    datasetFingerprint,
    fileName: options.fileName,
    fileSizeBytes: options.fileSizeBytes,
    fileExtension: ext,
    importedAt: new Date().toISOString(),
    sheetNames,
    selectedSheetName: chosen.sheetName,
    headerRowIndex: chosen.headerRowIndex,
    originalHeaders: chosen.headers,
    hasAmbiguousSheetChoice,
    sheetCandidates,
    hasMacrosOrComplexFeaturesWarning,
    columnMappings: finalMappings,
    additionalOutboundModeColumns: chosen.additionalOutboundModeColumns,
    piiColumnsDetected: chosen.piiColumnsDetected,
    dataQualitySummary,
  };

  return {
    metadata,
    rows,
    rawMatricesBySheet,
  };
}
