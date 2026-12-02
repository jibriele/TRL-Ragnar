import type {
  ConfidenceLevel,
  GeographicResolution,
  OriginPrecisionClass,
} from '../domain/types';

export const ADMIN_REFERENCE_SOURCE =
  'Referensi Wilayah Administratif Resmi BPS / Kemendagri Jabodetabek & Sekitarnya (Kepmendagri 100.1.1-6117, versi referensi 2026-12-01)';

/**
 * Placeholder / meaningless origin values that MUST NEVER be sent to Google Places / Geocoding API
 * and MUST NEVER be turned into fake coordinates (Chunk 03 §7).
 */
const PLACEHOLDER_TOKENS = new Set([
  '',
  '-',
  '--',
  'n/a',
  'na',
  'null',
  'none',
  'tidak ada',
  'tidak tahu',
  'tidak diisi',
  'tidak disebutkan',
  'belum diisi',
  'rumah',
  'dari rumah',
  'rumah saya',
  'kos',
  'kost',
  'kosan',
  'kos-kosan',
  'kontrakan',
  'apartemen',
  'asrama',
  'kec',
  'kec.',
  'kecamatan',
  'kota',
  'kab',
  'kab.',
  'kabupaten',
  'kel',
  'kel.',
  'kelurahan',
  'jakarta',
  'indonesia',
  'jabodetabek',
]);

interface AdminCityEntry {
  canonicalName: string;
  province: string;
  representativeProxyQuery: string;
  aliases: string[];
  subdistricts: string[];
}

/**
 * Curated BPS/Kemendagri Jabodetabek & surrounding administrative hierarchy.
 * Representative proxy queries are ALWAYS the consistent administrative center
 * (Kantor Kecamatan / Kantor Wali Kota / Kantor Bupati) — NEVER chosen based on
 * proximity to Universitas Trisakti Kampus A!
 */
const ADMIN_CITY_REGISTRY: readonly AdminCityEntry[] = [
  {
    canonicalName: 'Jakarta Barat',
    province: 'DKI Jakarta',
    representativeProxyQuery: 'Kantor Wali Kota Administrasi Jakarta Barat, DKI Jakarta, Indonesia',
    aliases: ['jakarta barat', 'jakbar', 'kota administrasi jakarta barat', 'kota jakarta barat'],
    subdistricts: [
      'cengkareng',
      'grogol petamburan',
      'kalideres',
      'kebon jeruk',
      'kembangan',
      'palmerah',
      'taman sari',
      'tambora',
    ],
  },
  {
    canonicalName: 'Jakarta Pusat',
    province: 'DKI Jakarta',
    representativeProxyQuery: 'Kantor Wali Kota Administrasi Jakarta Pusat, DKI Jakarta, Indonesia',
    aliases: ['jakarta pusat', 'jakpus', 'kota administrasi jakarta pusat', 'kota jakarta pusat'],
    subdistricts: [
      'cempaka putih',
      'gambir',
      'johar baru',
      'kemayoran',
      'menteng',
      'sawah besar',
      'senen',
      'tanah abang',
    ],
  },
  {
    canonicalName: 'Jakarta Selatan',
    province: 'DKI Jakarta',
    representativeProxyQuery: 'Kantor Wali Kota Administrasi Jakarta Selatan, DKI Jakarta, Indonesia',
    aliases: ['jakarta selatan', 'jaksel', 'kota administrasi jakarta selatan', 'kota jakarta selatan'],
    subdistricts: [
      'cilandak',
      'jagakarsa',
      'kebayoran baru',
      'kebayoran lama',
      'mampang prapatan',
      'pancoran',
      'pasar minggu',
      'pesanggrahan',
      'setiabudi',
      'tebet',
    ],
  },
  {
    canonicalName: 'Jakarta Timur',
    province: 'DKI Jakarta',
    representativeProxyQuery: 'Kantor Wali Kota Administrasi Jakarta Timur, DKI Jakarta, Indonesia',
    aliases: ['jakarta timur', 'jaktim', 'kota administrasi jakarta timur', 'kota jakarta timur'],
    subdistricts: [
      'cakung',
      'cipayung',
      'ciracas',
      'duren sawit',
      'jatinegara',
      'kramat jati',
      'makasar',
      'matraman',
      'pasar rebo',
      'pulo gadung',
    ],
  },
  {
    canonicalName: 'Jakarta Utara',
    province: 'DKI Jakarta',
    representativeProxyQuery: 'Kantor Wali Kota Administrasi Jakarta Utara, DKI Jakarta, Indonesia',
    aliases: ['jakarta utara', 'jakut', 'kota administrasi jakarta utara', 'kota jakarta utara'],
    subdistricts: [
      'cilincing',
      'kelapa gading',
      'koja',
      'pademangan',
      'penjaringan',
      'tanjung priok',
    ],
  },
  {
    canonicalName: 'Kota Depok',
    province: 'Jawa Barat',
    representativeProxyQuery: 'Kantor Wali Kota Depok, Jawa Barat, Indonesia',
    aliases: ['kota depok', 'depok'],
    subdistricts: [
      'beji',
      'bojongsari',
      'cilodong',
      'cimanggis',
      'cinere',
      'cipayung',
      'limo',
      'pancoran mas',
      'sawangan',
      'sukmajaya',
      'tapos',
    ],
  },
  {
    canonicalName: 'Kota Bogor',
    province: 'Jawa Barat',
    representativeProxyQuery: 'Kantor Wali Kota Bogor, Jawa Barat, Indonesia',
    aliases: ['kota bogor'],
    subdistricts: [
      'bogor barat',
      'bogor selatan',
      'bogor tengah',
      'bogor timur',
      'bogor utara',
      'tanah sareal',
    ],
  },
  {
    canonicalName: 'Kabupaten Bogor',
    province: 'Jawa Barat',
    representativeProxyQuery: 'Kantor Bupati Bogor, Cibinong, Jawa Barat, Indonesia',
    aliases: ['kabupaten bogor', 'kab bogor', 'kab. bogor'],
    subdistricts: [
      'babakan madang',
      'bojong gede',
      'bojonggede',
      'cibinong',
      'cileungsi',
      'ciomas',
      'cisarua',
      'citeureup',
      'gunung putri',
      'gunung sindur',
      'jonggol',
      'kemang',
      'parung',
      'parung panjang',
      'sentul',
      'tajurhalang',
    ],
  },
  {
    canonicalName: 'Kota Bekasi',
    province: 'Jawa Barat',
    representativeProxyQuery: 'Kantor Wali Kota Bekasi, Jawa Barat, Indonesia',
    aliases: ['kota bekasi'],
    subdistricts: [
      'bantar gebang',
      'bekasi barat',
      'bekasi selatan',
      'bekasi timur',
      'bekasi utara',
      'jatiasih',
      'jatisampurna',
      'medan satria',
      'mustika jaya',
      'pondok gede',
      'pondokgede',
      'pondok melati',
      'rawalumbu',
    ],
  },
  {
    canonicalName: 'Kabupaten Bekasi',
    province: 'Jawa Barat',
    representativeProxyQuery: 'Kantor Bupati Bekasi, Cikarang Pusat, Jawa Barat, Indonesia',
    aliases: ['kabupaten bekasi', 'kab bekasi', 'kab. bekasi'],
    subdistricts: [
      'babelan',
      'cibitung',
      'cikarang barat',
      'cikarang pusat',
      'cikarang selatan',
      'cikarang timur',
      'cikarang utara',
      'setu',
      'tambun selatan',
      'tambun utara',
      'tarumajaya',
    ],
  },
  {
    canonicalName: 'Kota Tangerang',
    province: 'Banten',
    representativeProxyQuery: 'Kantor Wali Kota Tangerang, Banten, Indonesia',
    aliases: ['kota tangerang'],
    subdistricts: [
      'batuceper',
      'benda',
      'cibodas',
      'ciledug',
      'cipondoh',
      'jatiuwung',
      'karang tengah',
      'karawaci',
      'larangan',
      'neglasari',
      'periuk',
      'pinang',
      'tangerang',
    ],
  },
  {
    canonicalName: 'Kota Tangerang Selatan',
    province: 'Banten',
    representativeProxyQuery: 'Kantor Wali Kota Tangerang Selatan, Banten, Indonesia',
    aliases: ['kota tangerang selatan', 'tangerang selatan', 'tangsel'],
    subdistricts: [
      'ciputat',
      'ciputat timur',
      'pamulang',
      'pondok aren',
      'serpong',
      'serpong utara',
      'setu',
    ],
  },
  {
    canonicalName: 'Kabupaten Tangerang',
    province: 'Banten',
    representativeProxyQuery: 'Kantor Bupati Tangerang, Tigaraksa, Banten, Indonesia',
    aliases: ['kabupaten tangerang', 'kab tangerang', 'kab. tangerang'],
    subdistricts: [
      'balaraja',
      'cikupa',
      'cisauk',
      'curug',
      'kelapa dua',
      'kosambi',
      'legok',
      'pagedangan',
      'pasar kemis',
      'sepatan',
      'teluknaga',
      'tigaraksa',
    ],
  },
  {
    canonicalName: 'Kota Bandung',
    province: 'Jawa Barat',
    representativeProxyQuery: 'Kantor Wali Kota Bandung, Jawa Barat, Indonesia',
    aliases: ['kota bandung', 'bandung'],
    subdistricts: [],
  },
  {
    canonicalName: 'Kota Cirebon',
    province: 'Jawa Barat',
    representativeProxyQuery: 'Kantor Wali Kota Cirebon, Jawa Barat, Indonesia',
    aliases: ['kota cirebon', 'cirebon'],
    subdistricts: [],
  },
  {
    canonicalName: 'Kota Serang',
    province: 'Banten',
    representativeProxyQuery: 'Kantor Wali Kota Serang, Banten, Indonesia',
    aliases: ['kota serang'],
    subdistricts: [],
  },
  {
    canonicalName: 'Kabupaten Karawang',
    province: 'Jawa Barat',
    representativeProxyQuery: 'Kantor Bupati Karawang, Jawa Barat, Indonesia',
    aliases: ['kabupaten karawang', 'karawang'],
    subdistricts: [],
  },
];

const HOMONYM_BASES = ['bogor', 'bekasi', 'tangerang'] as const;

function cleanGeoText(raw: string): string {
  return (raw || '')
    .normalize('NFKC')
    .replace(/\uFEFF/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleCase(str: string): string {
  return str
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(' ');
}

export function isPlaceholderOrigin(raw: string): boolean {
  const lower = cleanGeoText(raw)
    .toLowerCase()
    .replace(/[.,:;!?()\[\]]/g, '')
    .trim();
  if (!lower) return true;
  if (PLACEHOLDER_TOKENS.has(lower)) return true;
  if (lower.length <= 2) return true;
  if (/^(kec|kel|kab|kota|jl|jalan|no|rt|rw)\.?$/.test(lower)) return true;
  return false;
}

function detectExplicitStreetOrLandmark(originRaw: string): {
  kind: 'EXACT_ADDRESS' | 'PLACE_SPECIFIC' | 'NONE';
  cleaned: string;
} {
  const clean = cleanGeoText(originRaw);
  if (!clean || isPlaceholderOrigin(clean)) return {kind: 'NONE', cleaned: ''};
  const lower = clean.toLowerCase();

  // Street address indicators (Jl. / Jalan / Blok / No. / RT / RW / Kav.)
  if (
    /\b(jl\.?|jalan|gang|gg\.?|kav\.?|blok|no\.?\s*\d+|rt\.?\s*\d+|rw\.?\s*\d+)\b/i.test(
      clean
    )
  ) {
    return {kind: 'EXACT_ADDRESS', cleaned: clean};
  }

  // Specific named landmark / residence / complex / station / campus / mall
  if (
    /\b(perum|perumahan|cluster|residence|apartemen|apt\.?|tower|stasiun|terminal|mall|plaza|kampus|universitas|komplek|kompleks|bintaro|bsd|summarecon|pik|pantai indah kapuk|harapan indah|grand wisata|kota wisata|citra raya|metland|lippo|senayan|kemang|pondok indah|gading serpong|alam sutera)\b/i.test(
      lower
    )
  ) {
    return {kind: 'PLACE_SPECIFIC', cleaned: clean};
  }

  return {kind: 'NONE', cleaned: ''};
}

function findCityEntry(rawCity: string): AdminCityEntry | null {
  const lower = cleanGeoText(rawCity).toLowerCase();
  if (!lower) return null;
  for (const entry of ADMIN_CITY_REGISTRY) {
    if (
      entry.canonicalName.toLowerCase() === lower ||
      entry.aliases.some((alias) => alias === lower)
    ) {
      return entry;
    }
  }
  return null;
}

function findCitiesBySubdistrict(subdistrictRaw: string): AdminCityEntry[] {
  const lower = cleanGeoText(subdistrictRaw)
    .toLowerCase()
    .replace(/^kec\.?\s+/i, '')
    .replace(/^kecamatan\s+/i, '')
    .trim();
  if (!lower) return [];
  return ADMIN_CITY_REGISTRY.filter((entry) =>
    entry.subdistricts.some((s) => s === lower)
  );
}

/**
 * Resolves respondent origin with Indonesian administrative intelligence (Chunk 03 §6–§7):
 * - Blocks meaningless placeholders (`Rumah`, `Kec`, `-`, empty)
 * - Disambiguates Kota vs Kabupaten homonyms using subdistrict evidence
 * - Flags unresolved Kota/Kabupaten homonyms as AMBIGUOUS/PERLU_REVIEW without destination-proximity bias
 * - Assigns 5-tier OriginPrecisionClass cleanly
 */
export function resolveGeographicOrigin(params: {
  originRaw?: string;
  subdistrictRaw?: string;
  cityRegencyRaw?: string;
}): GeographicResolution {
  const rawOrigin = cleanGeoText(params.originRaw || '');
  const rawSub = cleanGeoText(params.subdistrictRaw || '')
    .replace(/^kec\.?\s+/i, '')
    .replace(/^kecamatan\s+/i, '')
    .trim();
  const rawCity = cleanGeoText(params.cityRegencyRaw || '');

  const combinedRaw = [rawOrigin, rawSub, rawCity].filter(Boolean).join(', ');

  // 1. Check if ALL geographic inputs are empty or meaningless placeholders
  const originIsPlaceholder = isPlaceholderOrigin(rawOrigin);
  const subIsPlaceholder = isPlaceholderOrigin(rawSub);
  const cityIsPlaceholder = isPlaceholderOrigin(rawCity);

  if (originIsPlaceholder && subIsPlaceholder && cityIsPlaceholder) {
    return {
      originRawCombined: combinedRaw || rawOrigin,
      normalizedQuery: '',
      streetOrLandmark: '',
      kelurahan: '',
      kecamatan: '',
      kotaKabupaten: '',
      provinsi: '',
      precisionClass: 'UNRESOLVED',
      isProxy: false,
      proxyMethodNote: null,
      isHomonymAmbiguous: false,
      homonymWarning: null,
      isBlockedPlaceholder: true,
      blockReason:
        'Lokasi asal kosong atau berupa placeholder generik ("Rumah", "Kos", "Kec", "-") tanpa konteks kecamatan/kota; diblokir sebelum API agar tidak membuat koordinat palsu.',
      confidence: 'LOW',
      evidenceSource: ADMIN_REFERENCE_SOURCE,
      requiresReview: true,
      reviewReason:
        'Lokasi asal tidak cukup spesifik (kosong atau placeholder generik); perlu klarifikasi.',
    };
  }

  // 2. Detect explicit homonym ambiguity like "Bogor", "Bekasi", "Tangerang", or "Kota/Kab. Tangerang"
  const cityLower = rawCity.toLowerCase();
  const originLower = rawOrigin.toLowerCase();
  const explicitStreetOrPlace = detectExplicitStreetOrLandmark(rawOrigin);

  // Try matching city/regency directly first
  let matchedCity = findCityEntry(rawCity);
  let matchedSub = subIsPlaceholder ? '' : titleCase(rawSub);

  // If city is missing/vague, see if originRaw mentions a known city or subdistrict
  if (!matchedCity && !originIsPlaceholder) {
    for (const entry of ADMIN_CITY_REGISTRY) {
      if (entry.aliases.some((alias) => originLower.includes(alias))) {
        matchedCity = entry;
        break;
      }
    }
  }

  // Try disambiguating using subdistrict against official registry!
  if (matchedSub) {
    const matchingCitiesForSub = findCitiesBySubdistrict(matchedSub);
    if (matchingCitiesForSub.length === 1) {
      if (!matchedCity) {
        matchedCity = matchingCitiesForSub[0];
      }
    } else if (matchingCitiesForSub.length > 1 && matchedCity) {
      // Already disambiguated by city!
    }
  }

  // Check for unresolved Kota vs Kabupaten homonym
  let isHomonymAmbiguous = false;
  let homonymWarning: string | null = null;

  for (const base of HOMONYM_BASES) {
    const mentionsBase =
      cityLower === base ||
      cityLower.includes(`kota/kab. ${base}`) ||
      cityLower.includes(`kota/kab ${base}`) ||
      cityLower.includes(`kota / kab ${base}`) ||
      cityLower.includes(`kota / kabupaten ${base}`) ||
      (!rawCity && !matchedSub && originLower === base);

    const hasExplicitDistinction =
      cityLower.includes(`kota ${base}`) ||
      cityLower.includes(`kabupaten ${base}`) ||
      cityLower.includes(`kab. ${base}`) ||
      cityLower.includes(`kab ${base}`) ||
      cityLower.includes('tangerang selatan') ||
      cityLower.includes('tangsel');

    const explicitSlashAmbiguity =
      cityLower.includes('kota/kab') ||
      cityLower.includes('kota / kab') ||
      cityLower.includes('perlu klarifikasi');

    if (mentionsBase && (!hasExplicitDistinction || explicitSlashAmbiguity)) {
      // Can subdistrict disambiguate it?
      const disambiguatedBySub = matchedSub
        ? findCitiesBySubdistrict(matchedSub).filter((c) =>
            c.canonicalName.toLowerCase().includes(base)
          )
        : [];
      if (disambiguatedBySub.length === 1) {
        matchedCity = disambiguatedBySub[0];
      } else {
        isHomonymAmbiguous = true;
        homonymWarning = `Wilayah "${rawCity || rawOrigin}" bersifat homonim administratif (Kota ${titleCase(base)} vs Kabupaten ${titleCase(base)}) tanpa bukti kecamatan pembeda. Sistem melarang memilih proksi berdasarkan kedekatan ke Kampus A Trisakti.`;
      }
    }
  }

  // If homonym is unresolved and there's no exact street address, hold for review!
  if (isHomonymAmbiguous && explicitStreetOrPlace.kind === 'NONE') {
    return {
      originRawCombined: combinedRaw,
      normalizedQuery: '',
      streetOrLandmark: '',
      kelurahan: '',
      kecamatan: matchedSub,
      kotaKabupaten: rawCity || titleCase(rawOrigin),
      provinsi: '',
      precisionClass: 'UNRESOLVED',
      isProxy: false,
      proxyMethodNote: null,
      isHomonymAmbiguous: true,
      homonymWarning,
      isBlockedPlaceholder: false,
      blockReason: null,
      confidence: 'LOW',
      evidenceSource: ADMIN_REFERENCE_SOURCE,
      requiresReview: true,
      reviewReason: homonymWarning,
    };
  }

  // 3. Determine precision tier & deterministic representative query
  const canonicalCityName = matchedCity?.canonicalName || (cityIsPlaceholder ? '' : titleCase(rawCity));
  const canonicalProvince = matchedCity?.province || '';

  // Tier 1 / Tier 2: Exact Address or Specific Place
  if (explicitStreetOrPlace.kind === 'EXACT_ADDRESS' || explicitStreetOrPlace.kind === 'PLACE_SPECIFIC') {
    const precisionClass: OriginPrecisionClass = explicitStreetOrPlace.kind;
    const queryParts = [
      explicitStreetOrPlace.cleaned,
      matchedSub ? `Kecamatan ${matchedSub}` : '',
      canonicalCityName,
      canonicalProvince,
      'Indonesia',
    ].filter(Boolean);

    return {
      originRawCombined: combinedRaw,
      normalizedQuery: queryParts.join(', '),
      streetOrLandmark: explicitStreetOrPlace.cleaned,
      kelurahan: '',
      kecamatan: matchedSub,
      kotaKabupaten: canonicalCityName,
      provinsi: canonicalProvince,
      precisionClass,
      isProxy: false,
      proxyMethodNote: null,
      isHomonymAmbiguous,
      homonymWarning,
      isBlockedPlaceholder: false,
      blockReason: null,
      confidence: canonicalCityName ? 'HIGH' : 'MEDIUM',
      evidenceSource: ADMIN_REFERENCE_SOURCE,
      requiresReview: false,
      reviewReason: null,
    };
  }

  // Tier 2.5 / Kelurahan-level administrative resolution (e.g., Tegal Alur, Kalideres — audit M-004!)
  // NEVER automatically overwrite an explicit Kelurahan address into "Kantor Kecamatan"!
  const KNOWN_KELURAHAN_TO_SUBDISTRICT: Array<{
    kelurahan: string;
    kecamatan: string;
    city: string;
    province: string;
  }> = [
    {kelurahan: 'Tegal Alur', kecamatan: 'Kalideres', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Pegadungan', kecamatan: 'Kalideres', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Semanan', kecamatan: 'Kalideres', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Kamal', kecamatan: 'Kalideres', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Prepedan', kecamatan: 'Kalideres', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Jelambar', kecamatan: 'Grogol Petamburan', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Tanjung Duren', kecamatan: 'Grogol Petamburan', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Tomang', kecamatan: 'Grogol Petamburan', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Kemanggisan', kecamatan: 'Palmerah', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Duri Kepa', kecamatan: 'Kebon Jeruk', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Kedoya', kecamatan: 'Kebon Jeruk', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Kapuk', kecamatan: 'Cengkareng', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Rawa Buaya', kecamatan: 'Cengkareng', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Meruya', kecamatan: 'Kembangan', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Joglo', kecamatan: 'Kembangan', city: 'Jakarta Barat', province: 'DKI Jakarta'},
    {kelurahan: 'Bintara', kecamatan: 'Bekasi Barat', city: 'Kota Bekasi', province: 'Jawa Barat'},
    {kelurahan: 'Bekasi Jaya', kecamatan: 'Bekasi Timur', city: 'Kota Bekasi', province: 'Jawa Barat'},
    {kelurahan: 'Margahayu', kecamatan: 'Bekasi Timur', city: 'Kota Bekasi', province: 'Jawa Barat'},
  ];

  const matchedKelurahan = KNOWN_KELURAHAN_TO_SUBDISTRICT.find((item) =>
    originLower.includes(item.kelurahan.toLowerCase())
  );
  if (matchedKelurahan) {
    const kelSub = matchedSub || matchedKelurahan.kecamatan;
    const kelCity = canonicalCityName || matchedKelurahan.city;
    const kelProv = canonicalProvince || matchedKelurahan.province;
    const kelQuery = [
      `Kelurahan ${matchedKelurahan.kelurahan}`,
      `Kecamatan ${kelSub}`,
      kelCity,
      kelProv,
      'Indonesia',
    ]
      .filter(Boolean)
      .join(', ');

    return {
      originRawCombined: combinedRaw,
      normalizedQuery: kelQuery,
      streetOrLandmark: `Kelurahan ${matchedKelurahan.kelurahan}`,
      kelurahan: matchedKelurahan.kelurahan,
      kecamatan: kelSub,
      kotaKabupaten: kelCity,
      provinsi: kelProv,
      precisionClass: 'PLACE_SPECIFIC',
      isProxy: false,
      proxyMethodNote: null,
      isHomonymAmbiguous: false,
      homonymWarning: null,
      isBlockedPlaceholder: false,
      blockReason: null,
      confidence: 'HIGH',
      evidenceSource: ADMIN_REFERENCE_SOURCE,
      requiresReview: false,
      reviewReason: null,
    };
  }

  // Tier 3: Subdistrict Proxy (Kecamatan)
  if (matchedSub) {
    const subQuery = [
      `Kecamatan ${matchedSub}`,
      canonicalCityName,
      canonicalProvince,
      'Indonesia',
    ]
      .filter(Boolean)
      .join(', ');

    return {
      originRawCombined: combinedRaw,
      normalizedQuery: subQuery,
      streetOrLandmark: '',
      kelurahan: '',
      kecamatan: matchedSub,
      kotaKabupaten: canonicalCityName,
      provinsi: canonicalProvince,
      precisionClass: 'SUBDISTRICT_PROXY',
      isProxy: true,
      proxyMethodNote: `SUBDISTRICT_PROXY: Menggunakan titik representatif administratif konsisten Kecamatan ${matchedSub}${canonicalCityName ? `, ${canonicalCityName}` : ''} — bukan alamat aktual responden dan tidak dipilih berdasarkan kedekatan ke kampus.`,
      isHomonymAmbiguous: false,
      homonymWarning: null,
      isBlockedPlaceholder: false,
      blockReason: null,
      confidence: canonicalCityName ? 'MEDIUM' : 'LOW',
      evidenceSource: ADMIN_REFERENCE_SOURCE,
      requiresReview: false,
      reviewReason: null,
    };
  }

  // Tier 4: City / Regency Proxy
  if (canonicalCityName) {
    const cityQuery =
      matchedCity?.representativeProxyQuery ||
      `Pusat Pemerintahan ${canonicalCityName}, Indonesia`;
    return {
      originRawCombined: combinedRaw,
      normalizedQuery: cityQuery,
      streetOrLandmark: '',
      kelurahan: '',
      kecamatan: '',
      kotaKabupaten: canonicalCityName,
      provinsi: canonicalProvince,
      precisionClass: 'CITY_PROXY',
      isProxy: true,
      proxyMethodNote: `CITY_PROXY: Menggunakan titik representatif pusat administratif konsisten (${canonicalCityName}) karena alamat spesifik dan kecamatan tidak tersedia — bukan alamat aktual responden.`,
      isHomonymAmbiguous: false,
      homonymWarning: null,
      isBlockedPlaceholder: false,
      blockReason: null,
      confidence: 'MEDIUM',
      evidenceSource: ADMIN_REFERENCE_SOURCE,
      requiresReview: false,
      reviewReason: null,
    };
  }

  // Fallback: Raw non-placeholder place string without explicit city/subdistrict
  if (!originIsPlaceholder) {
    return {
      originRawCombined: combinedRaw,
      normalizedQuery: `${rawOrigin}, Jabodetabek, Indonesia`,
      streetOrLandmark: rawOrigin,
      kelurahan: '',
      kecamatan: '',
      kotaKabupaten: '',
      provinsi: '',
      precisionClass: 'PLACE_SPECIFIC',
      isProxy: false,
      proxyMethodNote: null,
      isHomonymAmbiguous: false,
      homonymWarning: null,
      isBlockedPlaceholder: false,
      blockReason: null,
      confidence: 'LOW',
      evidenceSource: ADMIN_REFERENCE_SOURCE,
      requiresReview: false,
      reviewReason: null,
    };
  }

  return {
    originRawCombined: combinedRaw,
    normalizedQuery: '',
    streetOrLandmark: '',
    kelurahan: '',
    kecamatan: '',
    kotaKabupaten: '',
    provinsi: '',
    precisionClass: 'UNRESOLVED',
    isProxy: false,
    proxyMethodNote: null,
    isHomonymAmbiguous: false,
    homonymWarning: null,
    isBlockedPlaceholder: true,
    blockReason: 'Konteks geografis tidak mencukupi untuk menentukan titik asal.',
    confidence: 'LOW',
    evidenceSource: ADMIN_REFERENCE_SOURCE,
    requiresReview: true,
    reviewReason: 'Lokasi asal tidak cukup spesifik; perlu klarifikasi.',
  };
}
