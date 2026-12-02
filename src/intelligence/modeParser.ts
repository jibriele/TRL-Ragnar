import type {
  CanonicalModeId,
  ConfidenceLevel,
  ModeDecisionCategory,
  ModeSegmentPlan,
  ProviderTravelMode,
  RespondentModePlan,
} from '../domain/types';
import {
  getAvailableTransitServicesForRegion,
  getTransitServiceByCanonicalMode,
} from './transitRegistry';

export const PIPE_OPERATIONAL_REASON =
  'Pilihan pertama dipakai sebagai representasi operasional sesuai aturan penelitian.';

/**
 * Official survey labels that naturally contain `/` as part of a single canonical category
 * (not an ambiguous multi-mode separator).
 */
const KNOWN_SINGLE_LABEL_SLASHES = new Set([
  'taksi online / taksi konvensional',
  'taksi / taksi online',
  'mikrotrans / jaklingko',
  'mikrotrans/jaklingko',
  'mikrotrans / jaklingko / angkot reguler',
  'mobil listrik / hybrid',
  'mobil listrik / hybrid (ev)',
  'mobil konvensional / pribadi',
  'bus umum / shuttle',
  'bus umum / bus kota',
  'bus umum / antar-kota',
  'bus umum / antarkota',
  'bus umum / angkot',
  'ojol / ojek online',
  'angkot / angkutan kota',
  'ride-hailing / taksi / bajaj',
  'ride-hailing/transportasi online',
  'ride-hailing/transportasi online (ojol/taksol langsung dari rumah ke kampus)',
  'jalan kaki / sepeda',
]);

function normalizeText(value: string): string {
  return (value || '')
    .normalize('NFKC')
    .replace(/\uFEFF/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeKey(value: string): string {
  return normalizeText(value).toLowerCase();
}

/**
 * Splits text by top-level arrow (`->`, `→`, `⇒`) while ignoring arrows inside parentheses.
 */
export function splitTopLevelArrows(raw: string): string[] {
  const clean = normalizeText(raw);
  if (!clean) return [];
  const parts: string[] = [];
  let buf = '';
  let depth = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '(') {
      depth++;
      buf += ch;
      continue;
    }
    if (ch === ')' && depth > 0) {
      depth--;
      buf += ch;
      continue;
    }
    if (depth === 0) {
      if (ch === '-' && clean[i + 1] === '>') {
        const trimmed = buf.trim();
        if (trimmed) parts.push(trimmed);
        buf = '';
        i += 1;
        continue;
      }
      if (ch === '→' || ch === '⇒') {
        const trimmed = buf.trim();
        if (trimmed) parts.push(trimmed);
        buf = '';
        continue;
      }
    }
    buf += ch;
  }
  const tail = buf.trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Splits text by top-level pipe (`|`) while ignoring pipes inside parentheses.
 */
export function splitTopLevelPipes(raw: string): string[] {
  const clean = normalizeText(raw);
  if (!clean) return [];
  const parts: string[] = [];
  let buf = '';
  let depth = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    if (depth === 0 && ch === '|') {
      const trimmed = buf.trim();
      if (trimmed) parts.push(trimmed);
      buf = '';
    } else {
      buf += ch;
    }
  }
  const tail = buf.trim();
  if (tail) parts.push(tail);
  return parts;
}

/**
 * Detects ambiguous top-level separators (`,`, `;`, `+`, `&`, `/`, ` dan `)
 * OUTSIDE parentheses and OUTSIDE known official dictionary slash labels.
 */
export function detectAmbiguousSeparators(segmentRaw: string): string[] {
  const clean = normalizeText(segmentRaw);
  if (!clean) return [];
  const lower = clean.toLowerCase();
  if (KNOWN_SINGLE_LABEL_SLASHES.has(lower)) {
    return [];
  }

  const found = new Set<string>();
  let depth = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')' && depth > 0) {
      depth--;
      continue;
    }
    if (depth === 0) {
      if (ch === ',') found.add(',');
      else if (ch === ';') found.add(';');
      else if (ch === '+') found.add('+');
      else if (ch === '&') found.add('&');
      else if (ch === '/') {
        const isKnownSlashSubstring =
          lower.includes('mikrotrans / jaklingko') ||
          lower.includes('mikrotrans/jaklingko') ||
          lower.includes('jaklingko / angkot') ||
          lower.includes('taksi online / taksi konvensional') ||
          lower.includes('taksi / taksi online') ||
          lower.includes('listrik / hybrid') ||
          lower.includes('jakarta / jabodebek') ||
          lower.includes('ride-hailing / taksi / bajaj') ||
          lower.includes('ride-hailing/transportasi online') ||
          lower.includes('tidak spesifik motor/mobil');
        if (!isKnownSlashSubstring) {
          found.add('/');
        }
      } else {
        const rest = clean.slice(i);
        if (/^\s+dan\s+/i.test(rest)) {
          found.add('dan');
        }
      }
    }
  }
  return Array.from(found);
}

interface SingleTokenClassification {
  canonicalModeId: CanonicalModeId;
  canonicalLabel: string;
  providerTravelMode: ProviderTravelMode | null;
  isTransit: boolean;
  isTechnicalNetworkProxy: boolean;
  networkProxyNote: string | null;
  requiresServiceVerification: boolean;
  decisionCategory: ModeDecisionCategory;
  confidence: ConfidenceLevel;
  reason: string;
}

function classifySingleModeToken(
  tokenRaw: string,
  regionContext?: {kecamatan?: string; kotaKabupaten?: string}
): SingleTokenClassification {
  const lower = normalizeKey(tokenRaw);

  if (!lower || lower === '-' || lower === 'n/a' || lower === 'tidak ada') {
    return {
      canonicalModeId: 'UNKNOWN',
      canonicalLabel: 'Tidak Diketahui',
      providerTravelMode: null,
      isTransit: false,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: false,
      decisionCategory: 'UNRESOLVED',
      confidence: 'LOW',
      reason: 'Jawaban moda kosong atau tidak dapat diidentifikasi.',
    };
  }

  // --- RAIL SERVICES (STRICTLY DISTINGUISHED) ---
  if (
    /\bkrl\b/.test(lower) ||
    lower.includes('commuter line') ||
    lower.includes('commuterline') ||
    lower.includes('kai commuter') ||
    /\bkci\b/.test(lower)
  ) {
    return {
      canonicalModeId: 'KRL_COMMUTER',
      canonicalLabel: 'KRL Commuter Line',
      providerTravelMode: 'TRANSIT',
      isTransit: true,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: true,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut secara eksplisit KRL Commuter Line.',
    };
  }

  if (/\bmrt\b/.test(lower) || lower.includes('mrtj') || lower.includes('ratangga')) {
    return {
      canonicalModeId: 'MRT_JAKARTA',
      canonicalLabel: 'MRT Jakarta',
      providerTravelMode: 'TRANSIT',
      isTransit: true,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: true,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut secara eksplisit MRT Jakarta.',
    };
  }

  // LRT Jakarta vs LRT Jabodebek MUST NEVER be equated!
  if (lower.includes('lrt')) {
    const hasJakarta = lower.includes('jakarta');
    const hasJabodebek =
      lower.includes('jabodebek') ||
      lower.includes('cibubur') ||
      lower.includes('bekasi') ||
      lower.includes('dukuh atas');

    if (hasJakarta && hasJabodebek) {
      return {
        canonicalModeId: 'RAIL_GENERIC',
        canonicalLabel: 'LRT (Perlu Klarifikasi Jakarta vs Jabodebek)',
        providerTravelMode: 'TRANSIT',
        isTransit: true,
        isTechnicalNetworkProxy: false,
        networkProxyNote: null,
        requiresServiceVerification: true,
        decisionCategory: 'AMBIGUOUS',
        confidence: 'LOW',
        reason:
          'Label menyebut LRT (Jakarta / Jabodebek) tanpa membedakan operator PT LRT Jakarta vs KAI LRT Jabodebek; ditandai untuk review/verifikasi koridor.',
      };
    }
    if (hasJakarta) {
      return {
        canonicalModeId: 'LRT_JAKARTA',
        canonicalLabel: 'LRT Jakarta',
        providerTravelMode: 'TRANSIT',
        isTransit: true,
        isTechnicalNetworkProxy: false,
        networkProxyNote: null,
        requiresServiceVerification: true,
        decisionCategory: 'EXPLICIT',
        confidence: 'HIGH',
        reason: 'Responden menyebut secara eksplisit LRT Jakarta (PT LRT Jakarta).',
      };
    }
    if (hasJabodebek) {
      return {
        canonicalModeId: 'LRT_JABODEBEK',
        canonicalLabel: 'LRT Jabodebek',
        providerTravelMode: 'TRANSIT',
        isTransit: true,
        isTechnicalNetworkProxy: false,
        networkProxyNote: null,
        requiresServiceVerification: true,
        decisionCategory: 'EXPLICIT',
        confidence: 'HIGH',
        reason: 'Responden menyebut secara eksplisit LRT Jabodebek (KAI).',
      };
    }
    return {
      canonicalModeId: 'RAIL_GENERIC',
      canonicalLabel: 'LRT (Tidak Spesifik Operator)',
      providerTravelMode: 'TRANSIT',
      isTransit: true,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: true,
      decisionCategory: 'AMBIGUOUS',
      confidence: 'LOW',
      reason:
        'Responden hanya menulis "LRT" tanpa membedakan LRT Jakarta dan LRT Jabodebek; perlu klarifikasi/verifikasi.',
    };
  }

  if (
    lower.includes('kereta antarkota') ||
    lower.includes('kereta jarak jauh') ||
    lower.includes('ka jarak jauh') ||
    /\bkai\b/.test(lower)
  ) {
    return {
      canonicalModeId: 'KA_ANTARKOTA',
      canonicalLabel: 'Kereta Antarkota (KAI)',
      providerTravelMode: 'TRANSIT',
      isTransit: true,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: true,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut secara eksplisit Kereta Antarkota / KAI.',
    };
  }

  // --- BUS & PUBLIC TRANSIT (STRICTLY DISTINGUISHED) ---
  if (
    lower.includes('transjakarta') ||
    lower.includes('trans jakarta') ||
    lower.includes('busway') ||
    /\btj\b/.test(lower)
  ) {
    return {
      canonicalModeId: 'TRANSJAKARTA',
      canonicalLabel: 'TransJakarta',
      providerTravelMode: 'TRANSIT',
      isTransit: true,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: true,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut secara eksplisit TransJakarta / Busway.',
    };
  }

  if (lower.includes('mikrotrans')) {
    return {
      canonicalModeId: 'MIKROTRANS',
      canonicalLabel: 'Mikrotrans',
      providerTravelMode: 'TRANSIT',
      isTransit: true,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: true,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut secara eksplisit Mikrotrans.',
    };
  }

  if (lower.includes('jaklingko') || lower.includes('jak lingko')) {
    return {
      canonicalModeId: 'JAKLINGKO',
      canonicalLabel: 'JakLingko',
      providerTravelMode: 'TRANSIT',
      isTransit: true,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: true,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut secara eksplisit JakLingko.',
    };
  }

  if (
    lower.includes('angkot') ||
    lower.includes('angkutan kota') ||
    lower.includes('mikrolet') ||
    /\bkwk\b/.test(lower)
  ) {
    return {
      canonicalModeId: 'ANGKOT',
      canonicalLabel: 'Angkot / Angkutan Kota',
      providerTravelMode: 'TRANSIT',
      isTransit: true,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: true,
      decisionCategory: 'EXPLICIT',
      confidence: 'MEDIUM',
      reason:
        'Responden menyebut Angkot / Angkutan Kota (tidak disamakan dengan TransJakarta; memerlukan bukti layanan/trayek atau review).',
    };
  }

  if (
    lower.includes('bus antarkota') ||
    lower.includes('bus antar-kota') ||
    lower.includes('shuttle') ||
    lower.includes('jr connexion') ||
    lower.includes('damri')
  ) {
    return {
      canonicalModeId: 'BUS_ANTARKOTA',
      canonicalLabel: 'Bus Antarkota / Shuttle',
      providerTravelMode: 'TRANSIT',
      isTransit: true,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: true,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut secara eksplisit Bus Antarkota / Shuttle.',
    };
  }

  if (
    lower.includes('bus umum') ||
    lower.includes('bus kota') ||
    lower.includes('bis umum') ||
    lower.includes('bis kota') ||
    lower.includes('transjabodetabek') ||
    lower.includes('mayasari') ||
    /\bbus\b/.test(lower)
  ) {
    return {
      canonicalModeId: 'BUS_UMUM',
      canonicalLabel: 'Bus Umum / Bus Kota',
      providerTravelMode: 'TRANSIT',
      isTransit: true,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: true,
      decisionCategory: 'EXPLICIT',
      confidence: 'MEDIUM',
      reason:
        'Responden menyebut Bus Umum / Bus Kota (dibedakan dari TransJakarta kecuali ada bukti operator spesifik).',
    };
  }

  // --- GENERIC RAIL ---
  if (lower.includes('kereta api') || lower === 'kereta' || lower === 'rail') {
    return {
      canonicalModeId: 'RAIL_GENERIC',
      canonicalLabel: 'Kereta Api (Generik)',
      providerTravelMode: 'TRANSIT',
      isTransit: true,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: true,
      decisionCategory: 'INFERRED',
      confidence: 'MEDIUM',
      reason:
        'Moda kereta disebut secara generik tanpa nama operator (KRL/MRT/LRT/KA); evaluasi kandidat rel yang tersedia.',
    };
  }

  // --- INDIVIDUAL / ROAD MODES ---
  // Bajaj MUST NOT automatically equate to motorcycle or car (Chunk 03 §5)
  if (lower.includes('bajaj') && !lower.includes('ride-hailing')) {
    return {
      canonicalModeId: 'BAJAJ',
      canonicalLabel: 'Bajaj',
      providerTravelMode: null,
      isTransit: false,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: false,
      decisionCategory: 'AMBIGUOUS',
      confidence: 'LOW',
      reason:
        'Bajaj tidak memiliki model routing khusus pada provider dan tidak boleh disamakan otomatis dengan sepeda motor atau mobil; memerlukan review/persetujuan proksi terpisah.',
    };
  }

  // Ojol / Ojek Online -> TWO_WHEELER labeled NETWORK_PROXY (never claims actual operator)
  if (
    lower.includes('ojol') ||
    lower.includes('ojek online') ||
    lower.includes('ojek') ||
    (lower.includes('gojek') && !lower.includes('taksi') && !lower.includes('gocar') && !lower.includes('mobil'))
  ) {
    return {
      canonicalModeId: 'OJOL_MOTOR',
      canonicalLabel: 'Ojek Online (Ojol)',
      providerTravelMode: 'TWO_WHEELER',
      isTransit: false,
      isTechnicalNetworkProxy: true,
      networkProxyNote:
        'NETWORK_PROXY: Menggunakan routing jaringan TWO_WHEELER sebagai proksi ojek online (bukan bukti operator aplikasi aktual).',
      requiresServiceVerification: false,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut secara eksplisit Ojek Online / Ojol (proksi jaringan TWO_WHEELER).',
    };
  }

  // Taksi Online / Taksi Konvensional -> DRIVE labeled NETWORK_PROXY
  if (
    lower.includes('taksi online') ||
    lower.includes('taksol') ||
    lower.includes('gocar') ||
    lower.includes('grabcar')
  ) {
    return {
      canonicalModeId: 'TAKSI_ONLINE',
      canonicalLabel: 'Taksi Online',
      providerTravelMode: 'DRIVE',
      isTransit: false,
      isTechnicalNetworkProxy: true,
      networkProxyNote:
        'NETWORK_PROXY: Menggunakan routing jaringan DRIVE sebagai proksi taksi online.',
      requiresServiceVerification: false,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut Taksi Online / Taksol (proksi jaringan DRIVE).',
    };
  }

  if (lower.includes('taksi') || lower.includes('taxi') || lower.includes('bluebird')) {
    return {
      canonicalModeId: 'TAKSI_KONVENSIONAL',
      canonicalLabel: 'Taksi Konvensional',
      providerTravelMode: 'DRIVE',
      isTransit: false,
      isTechnicalNetworkProxy: true,
      networkProxyNote:
        'NETWORK_PROXY: Menggunakan routing jaringan DRIVE sebagai proksi taksi konvensional.',
      requiresServiceVerification: false,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut Taksi Konvensional (proksi jaringan DRIVE).',
    };
  }

  // Generic Ride-Hailing (does not specify ojol motor vs taksol mobil)
  if (lower.includes('ride-hailing') || lower.includes('ride hailing') || lower.includes('transportasi online')) {
    return {
      canonicalModeId: 'RIDE_HAILING_GENERIK',
      canonicalLabel: 'Ride-Hailing (Generik)',
      providerTravelMode: null,
      isTransit: false,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: false,
      decisionCategory: 'AMBIGUOUS',
      confidence: 'LOW',
      reason:
        'Kategori "Ride-Hailing / Transportasi Online" tidak membedakan ojek motor (TWO_WHEELER) vs taksi mobil (DRIVE); ditandai AMBIGUOUS untuk review.',
    };
  }

  // Sepeda Motor (MUST check before Sepeda!)
  if (lower.includes('sepeda motor') || /\bmotor\b/.test(lower) || lower.includes('roda dua')) {
    return {
      canonicalModeId: 'SEPEDA_MOTOR',
      canonicalLabel: 'Sepeda Motor',
      providerTravelMode: 'TWO_WHEELER',
      isTransit: false,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: false,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut secara eksplisit Sepeda Motor (TWO_WHEELER).',
    };
  }

  // Mobil Pribadi
  if (lower.includes('mobil') || lower.includes('car') || lower.includes('roda empat')) {
    return {
      canonicalModeId: 'MOBIL_PRIBADI',
      canonicalLabel: 'Mobil Pribadi',
      providerTravelMode: 'DRIVE',
      isTransit: false,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: false,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut secara eksplisit Mobil (DRIVE).',
    };
  }

  // Generic Private Vehicle — NEVER auto-select TWO_WHEELER or DRIVE! (Chunk 03 §5)
  if (lower.includes('kendaraan pribadi') || lower.includes('private vehicle')) {
    return {
      canonicalModeId: 'KENDARAAN_PRIBADI_GENERIK',
      canonicalLabel: 'Kendaraan Pribadi (Tidak Spesifik Motor/Mobil)',
      providerTravelMode: null,
      isTransit: false,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: false,
      decisionCategory: 'AMBIGUOUS',
      confidence: 'LOW',
      reason:
        'Moda "Kendaraan Pribadi" tidak merinci sepeda motor atau mobil; aplikasi tidak memilih TWO_WHEELER maupun DRIVE secara diam-diam.',
    };
  }

  // Non-Motorized
  if (lower.includes('jalan kaki') || lower === 'walk' || lower === 'walking') {
    if (lower.includes('sepeda')) {
      return {
        canonicalModeId: 'JALAN_KAKI',
        canonicalLabel: 'Jalan Kaki / Sepeda (Perlu Klarifikasi)',
        providerTravelMode: null,
        isTransit: false,
        isTechnicalNetworkProxy: false,
        networkProxyNote: null,
        requiresServiceVerification: false,
        decisionCategory: 'AMBIGUOUS',
        confidence: 'LOW',
        reason:
          'Kategori gabungan "Jalan Kaki / Sepeda" tanpa rincian detail pergi; ditandai AMBIGUOUS agar tidak menebak WALK vs BICYCLE.',
      };
    }
    return {
      canonicalModeId: 'JALAN_KAKI',
      canonicalLabel: 'Jalan Kaki',
      providerTravelMode: 'WALK',
      isTransit: false,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: false,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut secara eksplisit Jalan Kaki (WALK).',
    };
  }

  if (lower.includes('sepeda') || lower === 'bicycle' || lower === 'gowes') {
    return {
      canonicalModeId: 'SEPEDA',
      canonicalLabel: 'Sepeda',
      providerTravelMode: 'BICYCLE',
      isTransit: false,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: false,
      decisionCategory: 'EXPLICIT',
      confidence: 'HIGH',
      reason: 'Responden menyebut secara eksplisit Sepeda (BICYCLE).',
    };
  }

  // Generic Public Transport ("Transportasi Umum Massal", "Angkutan Umum") -> INFERRED
  if (
    lower.includes('transportasi umum') ||
    lower.includes('angkutan umum') ||
    lower.includes('public transport') ||
    lower === 'transit' ||
    lower === 'umum'
  ) {
    const available = getAvailableTransitServicesForRegion({
      kecamatan: regionContext?.kecamatan || '',
      kotaKabupaten: regionContext?.kotaKabupaten || '',
    });
    const availNames = available.map((a) => a.service.name).join(', ');
    return {
      canonicalModeId: 'TRANSIT_GENERIC',
      canonicalLabel: 'Transportasi Umum (Inferensi Layanan Tersedia)',
      providerTravelMode: 'TRANSIT',
      isTransit: true,
      isTechnicalNetworkProxy: false,
      networkProxyNote: null,
      requiresServiceVerification: false,
      decisionCategory: 'INFERRED',
      confidence: 'MEDIUM',
      reason: availNames
        ? `Moda generik (${tokenRaw}); kandidat layanan yang tersedia pada wilayah asal: ${availNames}. Pilih jarak jaringan terpendek di antara kandidat valid.`
        : `Moda generik (${tokenRaw}); mengevaluasi kandidat angkutan umum yang benar-benar tersedia dari titik asal.`,
    };
  }

  return {
    canonicalModeId: 'UNKNOWN',
    canonicalLabel: tokenRaw,
    providerTravelMode: null,
    isTransit: false,
    isTechnicalNetworkProxy: false,
    networkProxyNote: null,
    requiresServiceVerification: false,
    decisionCategory: 'UNRESOLVED',
    confidence: 'LOW',
    reason: `Moda "${tokenRaw}" tidak dikenali dalam kamus kanonis; ditandai untuk review manual.`,
  };
}

export interface ParseRespondentModeInput {
  modePrimaryRaw?: string;
  modeOutbound1Raw?: string;
  modeOutboundTransitRaw?: string;
  modeOutboundExtraColumns?: string[];
  /** Passed strictly to record audit flag that return mode was ignored — NEVER read for outbound plan */
  modeReturnIgnoredRaw?: string;
  kecamatan?: string;
  kotaKabupaten?: string;
}

/**
 * Deterministic outbound-only mode grammar parser (Chunk 03).
 * Never mutates raw inputs; never uses return-trip columns for outbound routing.
 */
export function parseRespondentModePlan(input: ParseRespondentModeInput): RespondentModePlan {
  const primary = normalizeText(input.modePrimaryRaw || '');
  const outbound1 = normalizeText(input.modeOutbound1Raw || '');
  const transit = normalizeText(input.modeOutboundTransitRaw || '');
  const extras = (input.modeOutboundExtraColumns || [])
    .map((v) => normalizeText(v))
    .filter(Boolean);
  const returnRaw = normalizeText(input.modeReturnIgnoredRaw || '');

  // Outbound source precedence: detailed outbound leg 1 (+ transit/extra legs) over generic primary mode
  const rawPartsToChain: string[] = [];
  if (outbound1) rawPartsToChain.push(outbound1);
  else if (primary) rawPartsToChain.push(primary);

  if (transit) rawPartsToChain.push(transit);
  for (const extra of extras) {
    if (extra) rawPartsToChain.push(extra);
  }

  const combinedRaw = rawPartsToChain.join(' -> ');
  const modeRaw = outbound1 || primary || transit || '';
  const sourceCols: string[] = [];
  if (outbound1) sourceCols.push('Moda_Detail_Pergi_1');
  if (transit) sourceCols.push('Moda_Transit_Pergi_2_sd_5');
  if (extras.length > 0) sourceCols.push(`Moda_Pergi_Lanjutan(${extras.length})`);
  if (!outbound1 && primary) sourceCols.push('Moda_Utama');

  if (!combinedRaw) {
    return {
      modeRaw: '',
      modeSourceSummary: 'Kosong',
      decisionCategory: 'UNRESOLVED',
      confidence: 'LOW',
      reason: 'Kolom moda perjalanan pergi kosong.',
      evidence: [],
      segments: [],
      isMultimodal: false,
      unselectedPipeAlternatives: [],
      pipePolicyNote: null,
      ambiguousDelimiters: [],
      hasColumnConflict: false,
      conflictNote: null,
      returnColumnIgnored: Boolean(returnRaw),
      reviewReason: 'Moda perjalanan pergi tidak tersedia; tidak dapat menghitung rute.',
    };
  }

  // Step 1: Split top-level arrows (`->`, `→`, `⇒`) to preserve ordered multimodal sequence
  const arrowParts = splitTopLevelArrows(combinedRaw);

  // Check for ambiguous grouping like `A | B -> C | D` vs clean `A | B` or `A | B -> C`
  const allUnselectedPipes: string[] = [];
  const allAmbiguousDelimiters = new Set<string>();
  const segments: ModeSegmentPlan[] = [];
  const evidence: string[] = [];
  let hasInferred = false;
  let hasAmbiguous = false;
  let hasUnresolved = false;
  let pipeUsed = false;

  arrowParts.forEach((part, idx) => {
    const pipeParts = splitTopLevelPipes(part);
    const chosenPart = pipeParts[0] || part;
    const unselectedForSeg: string[] = [];
    if (pipeParts.length > 1) {
      pipeUsed = true;
      for (let p = 1; p < pipeParts.length; p++) {
        unselectedForSeg.push(pipeParts[p]);
        if (!allUnselectedPipes.includes(pipeParts[p])) {
          allUnselectedPipes.push(pipeParts[p]);
        }
      }
      // If pipe appears on a non-first segment inside an arrow chain (e.g. `A -> B | C`),
      // grouping `A -> (B | C)` vs `(A -> B) | C` is ambiguous!
      if (arrowParts.length > 1 && idx > 0) {
        allAmbiguousDelimiters.add('|_grouping');
        hasAmbiguous = true;
      }
    }

    const ambig = detectAmbiguousSeparators(chosenPart);
    for (const d of ambig) {
      allAmbiguousDelimiters.add(d);
      hasAmbiguous = true;
    }

    const classified = classifySingleModeToken(chosenPart, {
      kecamatan: input.kecamatan,
      kotaKabupaten: input.kotaKabupaten,
    });
    const svc = getTransitServiceByCanonicalMode(classified.canonicalModeId);

    if (classified.decisionCategory === 'INFERRED') hasInferred = true;
    if (classified.decisionCategory === 'AMBIGUOUS') hasAmbiguous = true;
    if (classified.decisionCategory === 'UNRESOLVED') hasUnresolved = true;

    evidence.push(`Segmen ${idx + 1}: ${classified.reason}`);
    segments.push({
      segmentIndex: idx + 1,
      rawSegmentText: chosenPart,
      canonicalModeId: classified.canonicalModeId,
      canonicalLabel: classified.canonicalLabel,
      serviceId: svc?.serviceId ?? null,
      providerTravelMode: classified.providerTravelMode,
      isTransit: classified.isTransit,
      isTechnicalNetworkProxy: classified.isTechnicalNetworkProxy,
      networkProxyNote: classified.networkProxyNote,
      requiresServiceVerification: classified.requiresServiceVerification,
      unselectedPipeAlternatives: unselectedForSeg,
    });
  });

  // Check column conflict between Moda_Utama and Moda_Detail_Pergi_1
  let hasColumnConflict = false;
  let conflictNote: string | null = null;
  if (primary && outbound1 && normalizeKey(primary) !== normalizeKey(outbound1)) {
    const primaryClass = classifySingleModeToken(primary);
    const outboundClass = classifySingleModeToken(outbound1);
    const primaryIsGeneric =
      primaryClass.canonicalModeId === 'TRANSIT_GENERIC' ||
      primaryClass.canonicalModeId === 'KENDARAAN_PRIBADI_GENERIK' ||
      primaryClass.canonicalModeId === 'RIDE_HAILING_GENERIK' ||
      normalizeKey(primary).includes('multi-moda') ||
      normalizeKey(primary).includes('kombinasi');

    if (
      !primaryIsGeneric &&
      primaryClass.canonicalModeId !== 'UNKNOWN' &&
      outboundClass.canonicalModeId !== 'UNKNOWN' &&
      primaryClass.canonicalModeId !== outboundClass.canonicalModeId &&
      primaryClass.providerTravelMode !== outboundClass.providerTravelMode
    ) {
      hasColumnConflict = true;
      conflictNote = `Konflik kolom: Moda_Utama="${primary}" berbeda dengan Moda_Detail_Pergi_1="${outbound1}". Sistem memprioritaskan detail pergi dan menandai catatan konflik.`;
      evidence.push(conflictNote);
    }
  }

  const ambiguousDelimiters = Array.from(allAmbiguousDelimiters);
  let decisionCategory: ModeDecisionCategory = 'EXPLICIT';
  if (hasUnresolved) decisionCategory = 'UNRESOLVED';
  else if (hasAmbiguous || ambiguousDelimiters.length > 0) decisionCategory = 'AMBIGUOUS';
  else if (hasInferred) decisionCategory = 'INFERRED';

  let confidence: ConfidenceLevel = 'HIGH';
  if (decisionCategory === 'AMBIGUOUS' || decisionCategory === 'UNRESOLVED') {
    confidence = 'LOW';
  } else if (
    decisionCategory === 'INFERRED' ||
    hasColumnConflict ||
    segments.some((s) => s.isTechnicalNetworkProxy)
  ) {
    confidence = 'MEDIUM';
  }

  let reviewReason: string | null = null;
  if (ambiguousDelimiters.length > 0) {
    reviewReason = `Jawaban moda mengandung separator ambigu (${ambiguousDelimiters.join(', ')}) pada "${combinedRaw}"; sistem tidak menebak arti alternatif vs urutan.`;
  } else if (decisionCategory === 'AMBIGUOUS' || decisionCategory === 'UNRESOLVED') {
    reviewReason =
      evidence[0] ||
      `Moda "${combinedRaw}" bersifat ${decisionCategory} dan memerlukan klarifikasi/review sebelum routing.`;
  }

  const pipePolicyNote = pipeUsed
    ? `${PIPE_OPERATIONAL_REASON} Alternatif tidak dipilih dicatat: ${allUnselectedPipes.join(', ')}.`
    : null;

  const reason =
    reviewReason ||
    (pipePolicyNote
      ? `${evidence.join(' ')} ${pipePolicyNote}`
      : evidence.join(' '));

  return {
    modeRaw: combinedRaw,
    modeSourceSummary: sourceCols.join(' + '),
    decisionCategory,
    confidence,
    reason,
    evidence,
    segments,
    isMultimodal: segments.length > 1,
    unselectedPipeAlternatives: allUnselectedPipes,
    pipePolicyNote,
    ambiguousDelimiters,
    hasColumnConflict,
    conflictNote,
    returnColumnIgnored: Boolean(returnRaw),
    reviewReason,
  };
}
