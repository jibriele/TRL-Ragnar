import type {
  CanonicalModeId,
  ConfidenceLevel,
  MainModeCategory,
  ModeDecisionCategory,
  ModeGranularRole,
  ModeSegmentPlan,
  ModeSegmentRole,
  ProviderTravelMode,
  RespondentModePlan,
  TravelPattern,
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
  'transjakarta / brt',
  'transjakarta/brt',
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

const LOCAL_PUBLIC_TRANSIT_GROUP = new Set<CanonicalModeId>([
  'MIKROTRANS',
  'JAKLINGKO',
  'ANGKOT',
]);

/**
 * Checks whether top-level slash-separated parts inside a single token represent
 * synonyms/equivalent labels for ONE mode group (e.g., `KRL / Commuter Line`, `Ojek Online / Ojol`,
 * `Mikrotrans / JakLingko / Angkot Reguler`) rather than conflicting transport classes.
 */
function areSlashPartsEquivalentOrSingleGroup(segmentRaw: string): boolean {
  const clean = normalizeText(segmentRaw);
  if (!clean.includes('/')) return false;
  const parts: string[] = [];
  let buf = '';
  let depth = 0;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    if (depth === 0 && ch === '/') {
      const t = buf.trim();
      if (t) parts.push(t);
      buf = '';
    } else {
      buf += ch;
    }
  }
  const tail = buf.trim();
  if (tail) parts.push(tail);
  if (parts.length <= 1) return true;

  const classifiedIds = parts.map((p) => classifySingleModeToken(p).canonicalModeId);
  if (classifiedIds.some((id) => id === 'UNKNOWN')) return false;

  const uniqueIds = new Set(classifiedIds);
  if (uniqueIds.size === 1) return true;
  if (classifiedIds.every((id) => LOCAL_PUBLIC_TRANSIT_GROUP.has(id))) return true;
  if (
    classifiedIds.every((id) => id === 'TAKSI_ONLINE' || id === 'TAKSI_KONVENSIONAL')
  ) {
    return true;
  }
  return false;
}

/**
 * Detects ambiguous top-level separators (`,`, `;`, `+`, `&`, `/`, ` dan `)
 * OUTSIDE parentheses and OUTSIDE known official dictionary/synonym slash labels.
 */
export function detectAmbiguousSeparators(segmentRaw: string): string[] {
  const clean = normalizeText(segmentRaw);
  if (!clean) return [];
  const lower = clean.toLowerCase();
  if (KNOWN_SINGLE_LABEL_SLASHES.has(lower)) {
    return [];
  }
  const slashIsSingleGroup = areSlashPartsEquivalentOrSingleGroup(clean);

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
          slashIsSingleGroup ||
          lower.includes('transjakarta / brt') ||
          lower.includes('transjakarta/brt') ||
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
    /\bbrt\b/.test(lower) ||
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
      reason: 'Responden menyebut secara eksplisit TransJakarta / BRT.',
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

export function getServiceCategoryForMode(canonicalModeId: CanonicalModeId): string {
  switch (canonicalModeId) {
    case 'KRL_COMMUTER':
      return 'Kereta Komuter (Angkutan Umum Massal)';
    case 'MRT_JAKARTA':
      return 'MRT / Rel Cepat Perkotaan (Angkutan Umum Massal)';
    case 'LRT_JAKARTA':
      return 'LRT Perkotaan — PT LRT Jakarta (Angkutan Umum Massal)';
    case 'LRT_JABODEBEK':
      return 'LRT Regional — KAI LRT Jabodebek (Angkutan Umum Massal)';
    case 'KA_ANTARKOTA':
      return 'Kereta Antarkota (Angkutan Umum Massal)';
    case 'RAIL_GENERIC':
      return 'Kereta Rel Generik (Angkutan Umum Massal)';
    case 'TRANSJAKARTA':
      return 'BRT / Bus Rapid Transit (Angkutan Umum Massal)';
    case 'BUS_ANTARKOTA':
      return 'Bus Antarkota / Shuttle (Angkutan Umum Massal)';
    case 'BUS_UMUM':
      return 'Bus Umum / Bus Kota (Angkutan Umum Massal)';
    case 'TRANSIT_GENERIC':
      return 'Angkutan Umum Generik (Inferensi Layanan)';
    case 'MIKROTRANS':
      return 'Mikrotrans / Pengumpan Terintegrasi (Angkutan Umum Lokal)';
    case 'JAKLINGKO':
      return 'JakLingko / Pengumpan Terintegrasi (Angkutan Umum Lokal)';
    case 'ANGKOT':
      return 'Angkot Reguler (Angkutan Umum Lokal)';
    case 'SEPEDA_MOTOR':
      return 'Sepeda Motor Pribadi (Kendaraan Pribadi)';
    case 'MOBIL_PRIBADI':
      return 'Mobil Pribadi (Kendaraan Pribadi)';
    case 'KENDARAAN_PRIBADI_GENERIK':
      return 'Kendaraan Pribadi Generik (Perlu Klarifikasi)';
    case 'OJOL_MOTOR':
      return 'Ojek Online / Ride-Hailing Roda Dua';
    case 'TAKSI_ONLINE':
      return 'Taksi Online / Ride-Hailing Roda Empat';
    case 'TAKSI_KONVENSIONAL':
      return 'Taksi Konvensional';
    case 'RIDE_HAILING_GENERIK':
      return 'Ride-Hailing Generik (Perlu Klarifikasi)';
    case 'BAJAJ':
      return 'Bajaj / Kendaraan Roda Tiga (Perlu Review)';
    case 'JALAN_KAKI':
      return 'Non-Motoris (Jalan Kaki)';
    case 'SEPEDA':
      return 'Non-Motoris (Sepeda)';
    default:
      return 'Tidak Diketahui';
  }
}

const MASS_PUBLIC_TRANSIT_MODES = new Set<CanonicalModeId>([
  'KRL_COMMUTER',
  'MRT_JAKARTA',
  'LRT_JAKARTA',
  'LRT_JABODEBEK',
  'KA_ANTARKOTA',
  'RAIL_GENERIC',
  'TRANSJAKARTA',
  'BUS_ANTARKOTA',
  'BUS_UMUM',
  'TRANSIT_GENERIC',
]);

const LOCAL_PUBLIC_TRANSIT_MODES = new Set<CanonicalModeId>([
  'MIKROTRANS',
  'JAKLINGKO',
  'ANGKOT',
]);

const FEEDER_ELIGIBLE_PRIVATE_OR_ON_DEMAND = new Set<CanonicalModeId>([
  'SEPEDA_MOTOR',
  'MOBIL_PRIBADI',
  'OJOL_MOTOR',
  'TAKSI_ONLINE',
  'TAKSI_KONVENSIONAL',
  'KENDARAAN_PRIBADI_GENERIK',
  'RIDE_HAILING_GENERIK',
  'BAJAJ',
  'SEPEDA',
  'JALAN_KAKI',
]);

const NON_MOTORIZED_MODES = new Set<CanonicalModeId>(['JALAN_KAKI', 'SEPEDA']);

const PRIVATE_VEHICLE_MODES = new Set<CanonicalModeId>([
  'SEPEDA_MOTOR',
  'MOBIL_PRIBADI',
  'KENDARAAN_PRIBADI_GENERIK',
]);

const RIDE_HAILING_OR_TAXI_MODES = new Set<CanonicalModeId>([
  'OJOL_MOTOR',
  'TAKSI_ONLINE',
  'TAKSI_KONVENSIONAL',
  'RIDE_HAILING_GENERIK',
  'BAJAJ',
]);

function deriveCategoryForModeId(modeId: CanonicalModeId): MainModeCategory {
  if (MASS_PUBLIC_TRANSIT_MODES.has(modeId)) return 'ANGKUTAN_UMUM_MASSAL';
  if (LOCAL_PUBLIC_TRANSIT_MODES.has(modeId)) return 'ANGKUTAN_UMUM_LOKAL';
  if (PRIVATE_VEHICLE_MODES.has(modeId)) return 'KENDARAAN_PRIBADI';
  if (RIDE_HAILING_OR_TAXI_MODES.has(modeId)) return 'RIDE_HAILING_TAKSI';
  if (NON_MOTORIZED_MODES.has(modeId)) return 'NON_MOTORIS';
  return 'TIDAK_DIKETAHUI';
}

export function formatSegmentRoleLabel(role?: ModeSegmentRole | null): string {
  switch (role) {
    case 'ACCESS_FEEDER':
      return 'Moda Pengumpan (Access / Feeder)';
    case 'MAIN_MODE':
      return 'Moda Utama';
    case 'TRANSFER_MODE':
      return 'Moda Transfer / Lanjutan';
    case 'EGRESS_MODE':
      return 'Moda Akhir (Egress)';
    case 'UNVERIFIED_ROLE':
      return 'Peran Belum Terverifikasi (Perlu Review)';
    default:
      return 'Belum Ditetapkan';
  }
}

export function formatGranularRoleLabel(role?: ModeGranularRole | null): string {
  switch (role) {
    case 'PRIVATE_FEEDER':
      return 'Private Feeder (Akses Kendaraan Pribadi/Ojol)';
    case 'PUBLIC_TRANSPORT_FEEDER':
      return 'Public Transport Feeder (Angkutan Umum Pengumpan)';
    case 'PUBLIC_TRANSPORT_TRUNK':
      return 'Public Transport Trunk (Angkutan Umum Utama)';
    case 'PUBLIC_TRANSPORT_TRANSFER':
      return 'Public Transport Transfer (Angkutan Umum Lanjutan)';
    case 'PRIVATE_EGRESS':
      return 'Private Egress (Akses Akhir ke Kampus)';
    case 'SINGLE_MAIN_MODE':
      return 'Moda Utama Tunggal';
    case 'UNVERIFIED_ROLE':
      return 'Peran Belum Terverifikasi';
    default:
      return 'Belum Ditetapkan';
  }
}

export function formatMainModeCategoryLabel(category?: MainModeCategory | null): string {
  switch (category) {
    case 'ANGKUTAN_UMUM_MASSAL':
      return 'Angkutan Umum Massal';
    case 'ANGKUTAN_UMUM_LOKAL':
      return 'Angkutan Umum Lokal';
    case 'KENDARAAN_PRIBADI':
      return 'Kendaraan Pribadi';
    case 'RIDE_HAILING_TAKSI':
      return 'Ride-Hailing / Taksi';
    case 'NON_MOTORIS':
      return 'Non-Motoris (Jalan Kaki / Sepeda)';
    case 'AMBIGU_PERLU_REVIEW':
      return 'Ambigu / Perlu Review';
    default:
      return 'Tidak Diketahui';
  }
}

export function formatTravelPatternLabel(pattern?: TravelPattern | null): string {
  switch (pattern) {
    case 'TUNGGAL':
      return 'Perjalanan Tunggal (1 Moda)';
    case 'MULTIMODA':
      return 'Perjalanan Multimoda (Berurutan)';
    case 'PERLU_REVIEW':
    default:
      return 'Perlu Review Klasifikasi';
  }
}

export function formatConfidenceLabel(conf?: ConfidenceLevel | null): string {
  switch (conf) {
    case 'HIGH':
      return 'Tinggi';
    case 'MEDIUM':
      return 'Sedang';
    case 'LOW':
    default:
      return 'Rendah';
  }
}

export function formatServiceVerificationLabel(
  status:
    | 'VERIFIED'
    | 'VERIFIED_OPERATOR'
    | 'VERIFIED_LINE'
    | 'VERIFIED_STATION_CORRIDOR'
    | 'INFERRED_SERVICE'
    | 'SERVICE_UNVERIFIED'
    | 'NOT_APPLICABLE'
): string {
  switch (status) {
    case 'VERIFIED_OPERATOR':
      return 'Terverifikasi Operator (VERIFIED_OPERATOR)';
    case 'VERIFIED_LINE':
      return 'Terverifikasi Jalur (VERIFIED_LINE)';
    case 'VERIFIED_STATION_CORRIDOR':
      return 'Terverifikasi Koridor Stasiun (VERIFIED_STATION_CORRIDOR)';
    case 'INFERRED_SERVICE':
      return 'Layanan Terinferensi (INFERRED_SERVICE)';
    case 'VERIFIED':
      return 'Layanan Terverifikasi';
    case 'SERVICE_UNVERIFIED':
      return 'Layanan Belum Terverifikasi';
    case 'NOT_APPLICABLE':
      return 'Tidak Memerlukan Verifikasi Transit';
  }
}

export function formatTransferVerificationLabel(
  status:
    | 'VERIFIED_TRANSFER'
    | 'VERIFIED_REGISTRY_HUB'
    | 'VERIFIED_PROVIDER_ROUTE'
    | 'REGISTRY_CANDIDATE'
    | 'TRANSFER_UNVERIFIED'
    | 'TRANSFER_BELUM_TERVERIFIKASI'
    | 'NOT_APPLICABLE'
): string {
  switch (status) {
    case 'VERIFIED_PROVIDER_ROUTE':
      return 'Simpul Terverifikasi Provider (VERIFIED_PROVIDER_ROUTE)';
    case 'VERIFIED_REGISTRY_HUB':
      return 'Simpul Terverifikasi Registri (VERIFIED_REGISTRY_HUB)';
    case 'REGISTRY_CANDIDATE':
      return 'Kandidat Simpul Registri (REGISTRY_CANDIDATE)';
    case 'VERIFIED_TRANSFER':
      return 'Simpul Transfer Terverifikasi';
    case 'TRANSFER_UNVERIFIED':
    case 'TRANSFER_BELUM_TERVERIFIKASI':
      return 'Simpul Transfer Belum Terverifikasi';
    case 'NOT_APPLICABLE':
      return 'Tidak Berlaku (Segmen Awal)';
  }
}

interface RoleClassificationOutput {
  segments: ModeSegmentPlan[];
  access_mode: string | null;
  main_mode: string | null;
  transfer_mode: string | null;
  egress_mode: string | null;
  main_mode_category: MainModeCategory;
  travel_pattern: TravelPattern;
  isMultimodalPublicTransport: boolean;
  mainModeGroupLabel: string | null;
  public_transport_chain: string[];
  private_feeder_mode: string | null;
  public_transport_feeder_mode: string | null;
  public_transport_trunk_mode: string | null;
  public_transport_transfer_mode: string | null;
  private_egress_mode: string | null;
  primaryMainModeId: CanonicalModeId;
  mainModeIds: CanonicalModeId[];
  accessModeId: CanonicalModeId | null;
  transferModeIds: CanonicalModeId[];
  egressModeId: CanonicalModeId | null;
  roleAmbiguous: boolean;
  roleReason: string;
}

/**
 * Classifies each segment's functional role (ACCESS_FEEDER, MAIN_MODE, TRANSFER_MODE, EGRESS_MODE)
 * AND explicit 5-way granular role (PRIVATE_FEEDER, PUBLIC_TRANSPORT_FEEDER,
 * PUBLIC_TRANSPORT_TRUNK, PUBLIC_TRANSPORT_TRANSFER, PRIVATE_EGRESS).
 */
function classifyModeChainRoles(params: {
  segments: ModeSegmentPlan[];
  pipeUsed: boolean;
  unselectedPipes: string[];
  hasAmbiguousTokenOrDelimiter: boolean;
  hasUnresolvedToken: boolean;
}): RoleClassificationOutput {
  const segs = params.segments.map((s) => ({...s}));

  if (segs.length === 0) {
    return {
      segments: segs,
      access_mode: null,
      main_mode: null,
      transfer_mode: null,
      egress_mode: null,
      main_mode_category: 'TIDAK_DIKETAHUI',
      travel_pattern: 'PERLU_REVIEW',
      isMultimodalPublicTransport: false,
      mainModeGroupLabel: null,
      public_transport_chain: [],
      private_feeder_mode: null,
      public_transport_feeder_mode: null,
      public_transport_trunk_mode: null,
      public_transport_transfer_mode: null,
      private_egress_mode: null,
      primaryMainModeId: 'UNKNOWN',
      mainModeIds: [],
      accessModeId: null,
      transferModeIds: [],
      egressModeId: null,
      roleAmbiguous: true,
      roleReason: 'Tidak ada segmen moda yang dapat diklasifikasikan.',
    };
  }

  // Case 1: Single segment (including pipe alternatives like `Motor | KRL` -> first option selected)
  if (segs.length === 1) {
    const only = segs[0];
    const isUnresolvedOrAmbig = params.hasUnresolvedToken || params.hasAmbiguousTokenOrDelimiter;
    only.segmentRole = isUnresolvedOrAmbig ? 'UNVERIFIED_ROLE' : 'MAIN_MODE';
    only.granularRole = isUnresolvedOrAmbig
      ? 'UNVERIFIED_ROLE'
      : only.isTransit
        ? 'PUBLIC_TRANSPORT_TRUNK'
        : 'SINGLE_MAIN_MODE';
    const cat: MainModeCategory = isUnresolvedOrAmbig
      ? only.canonicalModeId === 'UNKNOWN'
        ? 'TIDAK_DIKETAHUI'
        : 'AMBIGU_PERLU_REVIEW'
      : deriveCategoryForModeId(only.canonicalModeId);

    const pipeSuffix = params.pipeUsed
      ? ` Jawaban menggunakan pemisah alternatif "|" sehingga opsi pertama (${only.canonicalLabel}) dipilih sebagai moda tunggal, bukan perjalanan multimoda berurutan (alternatif lain dicatat: ${params.unselectedPipes.join(', ')}).`
      : '';

    const roleReason = isUnresolvedOrAmbig
      ? `Moda tunggal "${only.canonicalLabel}" memerlukan klarifikasi sebelum ditetapkan sebagai moda utama definitif.${pipeSuffix}`
      : `Perjalanan tunggal tanpa angkutan umum lanjutan; ${only.canonicalLabel} ditetapkan langsung sebagai moda utama (${formatMainModeCategoryLabel(cat)}).${pipeSuffix}`;

    return {
      segments: segs,
      access_mode: null,
      main_mode: only.canonicalLabel,
      transfer_mode: null,
      egress_mode: null,
      main_mode_category: cat,
      travel_pattern: isUnresolvedOrAmbig ? 'PERLU_REVIEW' : 'TUNGGAL',
      isMultimodalPublicTransport: false,
      mainModeGroupLabel: formatMainModeCategoryLabel(cat),
      public_transport_chain: only.isTransit ? [only.canonicalLabel] : [],
      private_feeder_mode: null,
      public_transport_feeder_mode: null,
      public_transport_trunk_mode: only.isTransit ? only.canonicalLabel : null,
      public_transport_transfer_mode: null,
      private_egress_mode: null,
      primaryMainModeId: only.canonicalModeId,
      mainModeIds: [only.canonicalModeId],
      accessModeId: null,
      transferModeIds: [],
      egressModeId: null,
      roleAmbiguous: false,
      roleReason,
    };
  }

  // Case 2: Sequential multimodal chain (`->`)
  const massTransitIndices: number[] = [];
  const anyTransitIndices: number[] = [];
  segs.forEach((seg, idx) => {
    if (MASS_PUBLIC_TRANSIT_MODES.has(seg.canonicalModeId)) {
      massTransitIndices.push(idx);
    }
    if (seg.isTransit) {
      anyTransitIndices.push(idx);
    }
  });

  // 2A. Chain contains Public Transport -> public transport is the MAIN MODE backbone!
  if (anyTransitIndices.length > 0) {
    const allSegmentsAreTransit = anyTransitIndices.length === segs.length;

    let firstMainIdx = anyTransitIndices[0];
    if (massTransitIndices.length > 0) {
      firstMainIdx = massTransitIndices[0];
    }
    const lastTransitIdx = anyTransitIndices[anyTransitIndices.length - 1];

    const accessSegs: ModeSegmentPlan[] = [];
    const privateFeederSegs: ModeSegmentPlan[] = [];
    const publicFeederSegs: ModeSegmentPlan[] = [];
    const mainTransitSegs: ModeSegmentPlan[] = [];
    const transferSegs: ModeSegmentPlan[] = [];
    const publicTransferSegs: ModeSegmentPlan[] = [];
    const egressSegs: ModeSegmentPlan[] = [];

    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (i < firstMainIdx) {
        seg.segmentRole = 'ACCESS_FEEDER';
        if (seg.isTransit || LOCAL_PUBLIC_TRANSIT_MODES.has(seg.canonicalModeId)) {
          seg.granularRole = 'PUBLIC_TRANSPORT_FEEDER';
          publicFeederSegs.push(seg);
        } else {
          seg.granularRole = 'PRIVATE_FEEDER';
          privateFeederSegs.push(seg);
        }
        accessSegs.push(seg);
      } else if (i === firstMainIdx) {
        seg.segmentRole = 'MAIN_MODE';
        seg.granularRole = 'PUBLIC_TRANSPORT_TRUNK';
        mainTransitSegs.push(seg);
      } else if (i <= lastTransitIdx) {
        seg.segmentRole = 'TRANSFER_MODE';
        if (seg.isTransit) {
          seg.granularRole = 'PUBLIC_TRANSPORT_TRANSFER';
          publicTransferSegs.push(seg);
          mainTransitSegs.push(seg);
        } else {
          seg.granularRole = 'PRIVATE_FEEDER';
        }
        transferSegs.push(seg);
      } else {
        seg.segmentRole = 'EGRESS_MODE';
        seg.granularRole = 'PRIVATE_EGRESS';
        egressSegs.push(seg);
      }
    }

    // Preserve ALL public transport services (including PUBLIC_TRANSPORT_FEEDER like Mikrotrans/JakLingko/Angkot)
    const allPublicTransportSegs = segs.filter((s) => s.isTransit);
    const publicTransportChain = allPublicTransportSegs.map((s) => s.canonicalLabel);
    const isMultimodalPublicTransport = allPublicTransportSegs.length > 1;

    const hasMassTransit =
      mainTransitSegs.some((s) => MASS_PUBLIC_TRANSIT_MODES.has(s.canonicalModeId)) ||
      allPublicTransportSegs.some((s) => MASS_PUBLIC_TRANSIT_MODES.has(s.canonicalModeId));
    const mainCategory: MainModeCategory = hasMassTransit
      ? 'ANGKUTAN_UMUM_MASSAL'
      : 'ANGKUTAN_UMUM_LOKAL';

    const mainLabels = mainTransitSegs.map((s) => s.canonicalLabel);
    let mainModeLabel: string;
    if (allSegmentsAreTransit && accessSegs.length === 0 && mainTransitSegs.length > 1) {
      mainModeLabel = `ANGKUTAN UMUM MULTIMODA (${mainLabels.join(' -> ')})`;
    } else if (mainTransitSegs.length > 1) {
      mainModeLabel = mainLabels.join(' -> ');
    } else {
      mainModeLabel = mainLabels[0];
    }

    const accessModeLabel = accessSegs.length > 0 ? accessSegs.map((s) => s.canonicalLabel).join(' -> ') : null;
    const transferModeLabel = transferSegs.length > 0 ? transferSegs.map((s) => s.canonicalLabel).join(' -> ') : null;
    const egressModeLabel = egressSegs.length > 0 ? egressSegs.map((s) => s.canonicalLabel).join(' -> ') : null;

    const privateFeederLabel =
      privateFeederSegs.length > 0 ? privateFeederSegs.map((s) => s.canonicalLabel).join(' -> ') : null;
    const publicFeederLabel =
      publicFeederSegs.length > 0 ? publicFeederSegs.map((s) => s.canonicalLabel).join(' -> ') : null;
    const publicTrunkLabel = mainTransitSegs[0]?.canonicalLabel ?? null;
    const publicTransferLabel =
      publicTransferSegs.length > 0 ? publicTransferSegs.map((s) => s.canonicalLabel).join(' -> ') : null;
    const privateEgressLabel = egressModeLabel;

    const mainModeGroupLabel = isMultimodalPublicTransport
      ? 'ANGKUTAN UMUM MULTIMODA'
      : formatMainModeCategoryLabel(mainCategory);

    const reasonParts: string[] = [];
    if (privateFeederLabel) {
      reasonParts.push(
        `${privateFeederLabel} berperan sebagai pengumpan (private feeder / access) menuju titik simpul angkutan umum, bukan moda utama.`
      );
    }
    if (publicFeederLabel) {
      reasonParts.push(
        `${publicFeederLabel} adalah angkutan umum pengumpan (PUBLIC TRANSPORT FEEDER) dan tetap dipertahankan dalam rangkaian angkutan umum (${publicTransportChain.join(' -> ')}).`
      );
    }
    if (allSegmentsAreTransit && mainTransitSegs.length > 1) {
      reasonParts.push(
        `Seluruh segmen (${mainLabels.join(' -> ')}) merupakan rangkaian ANGKUTAN UMUM MULTIMODA yang dipertahankan sesuai urutan.`
      );
    } else if (mainTransitSegs.length > 1) {
      reasonParts.push(
        `${mainTransitSegs[0].canonicalLabel} menjadi trunk dengan lanjutan ${mainTransitSegs
          .slice(1)
          .map((s) => s.canonicalLabel)
          .join(' -> ')} sehingga kategori perjalanan adalah ANGKUTAN UMUM MULTIMODA (${formatMainModeCategoryLabel(mainCategory)}).`
      );
    } else if (publicFeederLabel) {
      reasonParts.push(
        `${mainTransitSegs[0].canonicalLabel} menjadi angkutan umum utama (trunk) setelah pengumpan umum ${publicFeederLabel}, sehingga seluruh segmen angkutan umum (${publicTransportChain.join(' -> ')}) dipertahankan.`
      );
    } else {
      reasonParts.push(
        `${mainTransitSegs[0].canonicalLabel} ditetapkan sebagai moda utama (${formatMainModeCategoryLabel(mainCategory)}).`
      );
    }
    if (egressModeLabel) {
      reasonParts.push(
        `${egressModeLabel} berperan sebagai moda akhir (private egress) dari stasiun/halte menuju kampus.`
      );
    }

    return {
      segments: segs,
      access_mode: accessModeLabel,
      main_mode: mainModeLabel,
      transfer_mode: transferModeLabel,
      egress_mode: egressModeLabel,
      main_mode_category: mainCategory,
      travel_pattern: params.hasAmbiguousTokenOrDelimiter || params.hasUnresolvedToken ? 'PERLU_REVIEW' : 'MULTIMODA',
      isMultimodalPublicTransport,
      mainModeGroupLabel,
      public_transport_chain: publicTransportChain,
      private_feeder_mode: privateFeederLabel,
      public_transport_feeder_mode: publicFeederLabel,
      public_transport_trunk_mode: publicTrunkLabel,
      public_transport_transfer_mode: publicTransferLabel,
      private_egress_mode: privateEgressLabel,
      primaryMainModeId: mainTransitSegs[0].canonicalModeId,
      mainModeIds: mainTransitSegs.map((s) => s.canonicalModeId),
      accessModeId: accessSegs[0]?.canonicalModeId ?? null,
      transferModeIds: transferSegs.map((s) => s.canonicalModeId),
      egressModeId: egressSegs[egressSegs.length - 1]?.canonicalModeId ?? null,
      roleAmbiguous: false,
      roleReason: reasonParts.join(' '),
    };
  }

  // 2B. Sequential chain with NO public transport:
  // If there is exactly 1 motorized private/ride-hailing mode plus non-motorized walk/bike access/egress,
  // the motorized mode is clearly MAIN_MODE and walk/bike is ACCESS_FEEDER or EGRESS_MODE.
  const motorizedIndices: number[] = [];
  segs.forEach((seg, idx) => {
    if (!NON_MOTORIZED_MODES.has(seg.canonicalModeId) && seg.canonicalModeId !== 'UNKNOWN') {
      motorizedIndices.push(idx);
    }
  });

  if (motorizedIndices.length === 1) {
    const mainIdx = motorizedIndices[0];
    const accessSegs: ModeSegmentPlan[] = [];
    const egressSegs: ModeSegmentPlan[] = [];
    for (let i = 0; i < segs.length; i++) {
      if (i < mainIdx) {
        segs[i].segmentRole = 'ACCESS_FEEDER';
        segs[i].granularRole = 'PRIVATE_FEEDER';
        accessSegs.push(segs[i]);
      } else if (i === mainIdx) {
        segs[i].segmentRole = 'MAIN_MODE';
        segs[i].granularRole = 'SINGLE_MAIN_MODE';
      } else {
        segs[i].segmentRole = 'EGRESS_MODE';
        segs[i].granularRole = 'PRIVATE_EGRESS';
        egressSegs.push(segs[i]);
      }
    }
    const mainSeg = segs[mainIdx];
    const cat = deriveCategoryForModeId(mainSeg.canonicalModeId);
    const accessLabel = accessSegs.length > 0 ? accessSegs.map((s) => s.canonicalLabel).join(' -> ') : null;
    const egressLabel = egressSegs.length > 0 ? egressSegs.map((s) => s.canonicalLabel).join(' -> ') : null;

    return {
      segments: segs,
      access_mode: accessLabel,
      main_mode: mainSeg.canonicalLabel,
      transfer_mode: null,
      egress_mode: egressLabel,
      main_mode_category: cat,
      travel_pattern: params.hasAmbiguousTokenOrDelimiter || params.hasUnresolvedToken ? 'PERLU_REVIEW' : 'MULTIMODA',
      isMultimodalPublicTransport: false,
      mainModeGroupLabel: formatMainModeCategoryLabel(cat),
      public_transport_chain: [],
      private_feeder_mode: accessLabel,
      public_transport_feeder_mode: null,
      public_transport_trunk_mode: null,
      public_transport_transfer_mode: null,
      private_egress_mode: egressLabel,
      primaryMainModeId: mainSeg.canonicalModeId,
      mainModeIds: [mainSeg.canonicalModeId],
      accessModeId: accessSegs[0]?.canonicalModeId ?? null,
      transferModeIds: [],
      egressModeId: egressSegs[egressSegs.length - 1]?.canonicalModeId ?? null,
      roleAmbiguous: false,
      roleReason: `Tidak terdapat angkutan umum; ${mainSeg.canonicalLabel} ditetapkan sebagai moda utama dengan segmen non-motoris sebagai akses/egress.`,
    };
  }

  // 2C. Unclear non-transit sequence (e.g. `Sepeda Motor -> Mobil Pribadi` or `Mobil -> Ojol` without transit context):
  const allAreFeederCandidates = segs.every((s) => FEEDER_ELIGIBLE_PRIVATE_OR_ON_DEMAND.has(s.canonicalModeId));
  segs.forEach((seg) => {
    seg.segmentRole = 'UNVERIFIED_ROLE';
    seg.granularRole = 'UNVERIFIED_ROLE';
  });

  return {
    segments: segs,
    access_mode: null,
    main_mode: null,
    transfer_mode: null,
    egress_mode: null,
    main_mode_category: 'AMBIGU_PERLU_REVIEW',
    travel_pattern: 'PERLU_REVIEW',
    isMultimodalPublicTransport: false,
    mainModeGroupLabel: 'Ambigu / Perlu Review',
    public_transport_chain: [],
    private_feeder_mode: null,
    public_transport_feeder_mode: null,
    public_transport_trunk_mode: null,
    public_transport_transfer_mode: null,
    private_egress_mode: null,
    primaryMainModeId: segs[0].canonicalModeId,
    mainModeIds: [],
    accessModeId: null,
    transferModeIds: [],
    egressModeId: null,
    roleAmbiguous: true,
    roleReason: allAreFeederCandidates
      ? `Rangkaian "${segs.map((s) => s.canonicalLabel).join(' -> ')}" memuat lebih dari satu kendaraan non-angkutan-umum tanpa konteks stasiun/halte transportasi umum; peran access vs moda utama tidak dapat dipastikan dan ditandai PERLU_REVIEW.`
      : `Peran segmen dalam rangkaian "${segs.map((s) => s.canonicalLabel).join(' -> ')}" tidak jelas tanpa konteks layanan transportasi umum; ditandai PERLU_REVIEW.`,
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
 * Deterministic outbound-only mode grammar parser with Access / Main / Transfer / Egress classification.
 * Never mutates raw inputs; never uses return-trip columns for outbound routing;
 * never blindly treats segments[0] as the main mode when it feeds public transport.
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
  const sourceCols: string[] = [];
  if (outbound1) sourceCols.push('Moda_Detail_Pergi_1');
  if (transit) sourceCols.push('Moda_Transit_Pergi_2_sd_5');
  if (extras.length > 0) sourceCols.push(`Moda_Pergi_Lanjutan(${extras.length})`);
  if (!outbound1 && primary) sourceCols.push('Moda_Utama');

  if (!combinedRaw) {
    return {
      modeRaw: '',
      modeSourceSummary: 'Kosong',
      raw_mode_response: '',
      normalized_mode_chain: [],
      access_mode: null,
      main_mode: null,
      transfer_mode: null,
      egress_mode: null,
      main_mode_category: 'TIDAK_DIKETAHUI',
      travel_pattern: 'PERLU_REVIEW',
      mode_classification_confidence: 'LOW',
      classification_reason: 'Kolom moda perjalanan pergi kosong.',
      primaryMainModeId: 'UNKNOWN',
      mainModeIds: [],
      accessModeId: null,
      transferModeIds: [],
      egressModeId: null,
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

  // Step 1: Split top-level arrows (`->`, `→`, `⇒`) to preserve ordered multimodal sequence.
  // Top-level pipe (`|`) is strictly alternative selection (first option), NEVER sequential multimodal.
  const arrowParts = splitTopLevelArrows(combinedRaw);

  const allUnselectedPipes: string[] = [];
  const allAmbiguousDelimiters = new Set<string>();
  const rawSegments: ModeSegmentPlan[] = [];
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
    rawSegments.push({
      segmentIndex: idx + 1,
      rawSegmentText: chosenPart,
      canonicalModeId: classified.canonicalModeId,
      canonicalLabel: classified.canonicalLabel,
      serviceCategory: getServiceCategoryForMode(classified.canonicalModeId),
      segmentRole: 'MAIN_MODE', // Assigned contextually by classifyModeChainRoles below
      serviceId: svc?.serviceId ?? null,
      providerTravelMode: classified.providerTravelMode,
      isTransit: classified.isTransit,
      isTechnicalNetworkProxy: classified.isTechnicalNetworkProxy,
      networkProxyNote: classified.networkProxyNote,
      requiresServiceVerification: classified.requiresServiceVerification,
      unselectedPipeAlternatives: unselectedForSeg,
    });
  });

  // Step 2: Classify functional segment roles (Access / Feeder, Main Mode, Transfer, Egress)
  const roleResult = classifyModeChainRoles({
    segments: rawSegments,
    pipeUsed,
    unselectedPipes: allUnselectedPipes,
    hasAmbiguousTokenOrDelimiter: hasAmbiguous || allAmbiguousDelimiters.size > 0,
    hasUnresolvedToken: hasUnresolved,
  });
  const segments = roleResult.segments;
  if (roleResult.roleAmbiguous) {
    hasAmbiguous = true;
  }
  evidence.push(`Klasifikasi Peran Moda: ${roleResult.roleReason}`);

  // Step 3: Check column conflict between Moda_Utama and derived main_mode (NOT raw first feeder leg!)
  let hasColumnConflict = false;
  let conflictNote: string | null = null;
  if (primary && outbound1 && normalizeKey(primary) !== normalizeKey(outbound1)) {
    const primaryClass = classifySingleModeToken(primary);
    const primaryIsGeneric =
      primaryClass.canonicalModeId === 'TRANSIT_GENERIC' ||
      primaryClass.canonicalModeId === 'KENDARAAN_PRIBADI_GENERIK' ||
      primaryClass.canonicalModeId === 'RIDE_HAILING_GENERIK' ||
      normalizeKey(primary).includes('multi-moda') ||
      normalizeKey(primary).includes('kombinasi');

    const matchesDerivedMain =
      roleResult.mainModeIds.includes(primaryClass.canonicalModeId) ||
      (primaryClass.isTransit &&
        (roleResult.main_mode_category === 'ANGKUTAN_UMUM_MASSAL' ||
          roleResult.main_mode_category === 'ANGKUTAN_UMUM_LOKAL')) ||
      segments.some(
        (s) =>
          (s.segmentRole === 'MAIN_MODE' || s.segmentRole === 'TRANSFER_MODE') &&
          s.providerTravelMode !== null &&
          s.providerTravelMode === primaryClass.providerTravelMode
      );

    if (
      !primaryIsGeneric &&
      primaryClass.canonicalModeId !== 'UNKNOWN' &&
      !matchesDerivedMain
    ) {
      hasColumnConflict = true;
      conflictNote = `Konflik kolom: Moda_Utama="${primary}" berbeda dengan moda utama hasil interpretasi detail pergi ("${roleResult.main_mode || combinedRaw}"). Sistem memprioritaskan rangkaian detail pergi dan menandai catatan konflik.`;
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
  } else if (roleResult.roleAmbiguous) {
    reviewReason = roleResult.roleReason;
  } else if (decisionCategory === 'AMBIGUOUS' || decisionCategory === 'UNRESOLVED') {
    reviewReason =
      evidence[0] ||
      `Moda "${combinedRaw}" bersifat ${decisionCategory} dan memerlukan klarifikasi/review sebelum routing.`;
  }

  const pipePolicyNote = pipeUsed
    ? `${PIPE_OPERATIONAL_REASON} Alternatif tidak dipilih dicatat: ${allUnselectedPipes.join(', ')}.`
    : null;

  const classificationReason = pipePolicyNote
    ? `${roleResult.roleReason} ${pipePolicyNote}`
    : roleResult.roleReason;

  const reason =
    reviewReason ||
    (pipePolicyNote
      ? `${evidence.join(' ')} ${pipePolicyNote}`
      : evidence.join(' '));

  return {
    modeRaw: combinedRaw,
    modeSourceSummary: sourceCols.join(' + '),
    raw_mode_response: combinedRaw,
    normalized_mode_chain: segments.map((s) => s.canonicalLabel),
    access_mode: roleResult.access_mode,
    main_mode: roleResult.main_mode,
    transfer_mode: roleResult.transfer_mode,
    egress_mode: roleResult.egress_mode,
    main_mode_category: roleResult.main_mode_category,
    travel_pattern: roleResult.travel_pattern,
    mode_classification_confidence: confidence,
    classification_reason: classificationReason,
    isMultimodalPublicTransport: roleResult.isMultimodalPublicTransport,
    mainModeGroupLabel: roleResult.mainModeGroupLabel,
    public_transport_chain: roleResult.public_transport_chain,
    private_feeder_mode: roleResult.private_feeder_mode,
    public_transport_feeder_mode: roleResult.public_transport_feeder_mode,
    public_transport_trunk_mode: roleResult.public_transport_trunk_mode,
    public_transport_transfer_mode: roleResult.public_transport_transfer_mode,
    private_egress_mode: roleResult.private_egress_mode,
    primaryMainModeId: roleResult.primaryMainModeId,
    mainModeIds: roleResult.mainModeIds,
    accessModeId: roleResult.accessModeId,
    transferModeIds: roleResult.transferModeIds,
    egressModeId: roleResult.egressModeId,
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

/**
 * Backward-compatibility hydrator for RespondentModePlan objects persisted in
 * IndexedDB prior to the Access/Main/Transfer/Egress & granular 5-role classification upgrade.
 * Never throws on legacy snapshots missing normalized_mode_chain or role fields.
 */
export function hydrateModePlanIfLegacy(modePlan: RespondentModePlan): RespondentModePlan {
  if (!modePlan) {
    return parseRespondentModePlan({modeOutbound1Raw: ''});
  }

  const rawSegments = Array.isArray(modePlan.segments) ? modePlan.segments : [];
  const alreadyHydrated =
    Array.isArray(modePlan.normalized_mode_chain) &&
    typeof modePlan.main_mode_category === 'string' &&
    typeof modePlan.travel_pattern === 'string' &&
    typeof modePlan.mode_classification_confidence === 'string' &&
    typeof modePlan.classification_reason === 'string' &&
    typeof modePlan.primaryMainModeId === 'string' &&
    typeof modePlan.isMultimodalPublicTransport === 'boolean' &&
    Array.isArray(modePlan.public_transport_chain) &&
    Array.isArray(modePlan.mainModeIds) &&
    rawSegments.every(
      (s) =>
        typeof s.segmentRole === 'string' &&
        typeof s.granularRole === 'string' &&
        typeof s.serviceCategory === 'string'
    );

  if (alreadyHydrated) {
    return modePlan;
  }

  const enrichedSegments: ModeSegmentPlan[] = rawSegments.map((s) => ({
    ...s,
    serviceCategory: s.serviceCategory || getServiceCategoryForMode(s.canonicalModeId),
    segmentRole: s.segmentRole || 'MAIN_MODE',
  }));

  const unselectedPipes = Array.isArray(modePlan.unselectedPipeAlternatives)
    ? modePlan.unselectedPipeAlternatives
    : [];
  const ambiguousDelims = Array.isArray(modePlan.ambiguousDelimiters)
    ? modePlan.ambiguousDelimiters
    : [];
  const pipeUsed = Boolean(modePlan.pipePolicyNote) || unselectedPipes.length > 0;
  const hasAmbiguous =
    modePlan.decisionCategory === 'AMBIGUOUS' || ambiguousDelims.length > 0;
  const hasUnresolved =
    modePlan.decisionCategory === 'UNRESOLVED' ||
    enrichedSegments.some((s) => s.canonicalModeId === 'UNKNOWN');

  const roleResult = classifyModeChainRoles({
    segments: enrichedSegments,
    pipeUsed,
    unselectedPipes,
    hasAmbiguousTokenOrDelimiter: hasAmbiguous,
    hasUnresolvedToken: hasUnresolved,
  });

  const decisionCategory = roleResult.roleAmbiguous ? 'AMBIGUOUS' : modePlan.decisionCategory;
  const confidence: ConfidenceLevel = roleResult.roleAmbiguous
    ? 'LOW'
    : modePlan.confidence || 'LOW';
  const classificationReason = modePlan.pipePolicyNote
    ? `${roleResult.roleReason} ${modePlan.pipePolicyNote}`
    : roleResult.roleReason;

  return {
    ...modePlan,
    raw_mode_response: modePlan.raw_mode_response || modePlan.modeRaw || '',
    normalized_mode_chain: roleResult.segments.map((s) => s.canonicalLabel),
    access_mode: roleResult.access_mode,
    main_mode: roleResult.main_mode,
    transfer_mode: roleResult.transfer_mode,
    egress_mode: roleResult.egress_mode,
    main_mode_category: roleResult.main_mode_category,
    travel_pattern: roleResult.travel_pattern,
    mode_classification_confidence: confidence,
    classification_reason: classificationReason,
    isMultimodalPublicTransport: roleResult.isMultimodalPublicTransport,
    mainModeGroupLabel: roleResult.mainModeGroupLabel,
    public_transport_chain: roleResult.public_transport_chain,
    private_feeder_mode: roleResult.private_feeder_mode,
    public_transport_feeder_mode: roleResult.public_transport_feeder_mode,
    public_transport_trunk_mode: roleResult.public_transport_trunk_mode,
    public_transport_transfer_mode: roleResult.public_transport_transfer_mode,
    private_egress_mode: roleResult.private_egress_mode,
    primaryMainModeId: roleResult.primaryMainModeId,
    mainModeIds: roleResult.mainModeIds,
    accessModeId: roleResult.accessModeId,
    transferModeIds: roleResult.transferModeIds,
    egressModeId: roleResult.egressModeId,
    decisionCategory,
    confidence,
    segments: roleResult.segments,
    isMultimodal: roleResult.segments.length > 1,
    unselectedPipeAlternatives: unselectedPipes,
    ambiguousDelimiters: ambiguousDelims,
    reviewReason: roleResult.roleAmbiguous
      ? modePlan.reviewReason || roleResult.roleReason
      : modePlan.reviewReason,
  };
}

