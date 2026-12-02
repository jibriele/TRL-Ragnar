import {
  TRANSIT_REGISTRY_VERSION,
  type CanonicalModeId,
  type TransitServiceDefinition,
} from '../domain/types';

export const TRANSIT_REGISTRY_SOURCE =
  'Registri Jaringan Transit Jabodetabek (PT KCI / PT TransJakarta / PT MRT Jakarta / PT LRT Jakarta / KAI LRT Jabodebek — Referensi Publik Terkurasi)';
export const TRANSIT_REGISTRY_UPDATED_AT = '2026-12-01';
export const TRANSIT_REGISTRY_LICENSE_NOTE =
  'Referensi identifikasi layanan/operator & simpul integrasi resmi untuk validasi penelitian; jadwal operasional aktual tunduk pada data operator/GTFS terkini.';

export interface VerifiedTransferEdge {
  edgeId: string;
  fromServiceId: string;
  toServiceId: string;
  hubName: string;
  hubAliases: string[];
  walkingConnectorMeters: number;
  directionalOnly?: boolean;
  source: string;
  updatedAt: string;
}

export const TRANSIT_SERVICE_REGISTRY: readonly TransitServiceDefinition[] = [
  {
    serviceId: 'kci_krl_commuter',
    canonicalModeId: 'KRL_COMMUTER',
    name: 'KRL Commuter Line',
    operator: 'PT Kereta Commuter Indonesia (KAI Commuter)',
    aliases: [
      'krl',
      'krl commuter line',
      'commuter line',
      'commuterline',
      'kereta commuter',
      'kai commuter',
      'kci',
    ],
    providerVehicleClasses: ['COMMUTER_TRAIN', 'HEAVY_RAIL', 'RAIL'],
    corridorRegions: [
      'jakarta pusat',
      'jakarta barat',
      'jakarta selatan',
      'jakarta timur',
      'jakarta utara',
      'kota depok',
      'kota bogor',
      'kabupaten bogor',
      'kota bekasi',
      'kabupaten bekasi',
      'kota tangerang',
      'kota tangerang selatan',
      'kabupaten tangerang',
    ],
    requiredEvidenceTokens: [
      'commuter',
      'krl',
      'kai commuter',
      'kci',
      'bogor line',
      'cikarang line',
      'rangkasbitung line',
      'tangerang line',
      'tanjung priok line',
      'stasiun',
    ],
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
    licenseNote: TRANSIT_REGISTRY_LICENSE_NOTE,
    verificationGuidance:
      'Vehicle class RAIL saja tidak membuktikan KRL Commuter Line; perlu bukti agency/line KAI Commuter/KRL atau stasiun KRL.',
  },
  {
    serviceId: 'mrt_jakarta_ns',
    canonicalModeId: 'MRT_JAKARTA',
    name: 'MRT Jakarta',
    operator: 'PT MRT Jakarta (Perseroda)',
    aliases: ['mrt', 'mrt jakarta', 'mrtj', 'ratangga', 'north-south line mrt'],
    providerVehicleClasses: ['SUBWAY', 'HEAVY_RAIL'],
    corridorRegions: ['jakarta selatan', 'jakarta pusat'],
    requiredEvidenceTokens: ['mrt', 'mrt jakarta', 'mrtj', 'lebak bulus', 'bundaran hi'],
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
    licenseNote: TRANSIT_REGISTRY_LICENSE_NOTE,
    verificationGuidance:
      'Memerlukan bukti operator/line MRT Jakarta (tidak boleh disamakan dengan KRL atau LRT).',
  },
  {
    serviceId: 'lrt_jakarta',
    canonicalModeId: 'LRT_JAKARTA',
    name: 'LRT Jakarta',
    operator: 'PT LRT Jakarta',
    aliases: ['lrt jakarta', 'lrtj', 'lrt kelapa gading', 'lrt velodrome'],
    providerVehicleClasses: ['LIGHT_RAIL'],
    corridorRegions: ['jakarta utara', 'jakarta timur', 'jakarta pusat'],
    requiredEvidenceTokens: ['lrt jakarta', 'lrtj', 'pegangsaan dua', 'velodrome', 'kelapa gading'],
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
    licenseNote: TRANSIT_REGISTRY_LICENSE_NOTE,
    verificationGuidance:
      'LRT Jakarta berbeda operator dan koridor dari LRT Jabodebek; wajib bukti LRT Jakarta.',
  },
  {
    serviceId: 'kai_lrt_jabodebek',
    canonicalModeId: 'LRT_JABODEBEK',
    name: 'LRT Jabodebek',
    operator: 'PT Kereta Api Indonesia (Divisi LRT Jabodebek)',
    aliases: ['lrt jabodebek', 'lrt cibubur', 'lrt bekasi', 'lrt dukuh atas'],
    providerVehicleClasses: ['LIGHT_RAIL'],
    corridorRegions: ['jakarta pusat', 'jakarta selatan', 'jakarta timur', 'kota bekasi', 'kota depok'],
    requiredEvidenceTokens: ['lrt jabodebek', 'cibubur line', 'bekasi line', 'jatimulya', 'harjamukti', 'cawang'],
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
    licenseNote: TRANSIT_REGISTRY_LICENSE_NOTE,
    verificationGuidance:
      'LRT Jabodebek berbeda dari LRT Jakarta; wajib bukti operator KAI LRT Jabodebek / jalur Cibubur atau Bekasi.',
  },
  {
    serviceId: 'kai_antarkota',
    canonicalModeId: 'KA_ANTARKOTA',
    name: 'Kereta Antarkota (KAI)',
    operator: 'PT Kereta Api Indonesia (Persero)',
    aliases: ['kereta antarkota', 'ka jarak jauh', 'kai', 'kereta api antarkota', 'kereta jarak jauh'],
    providerVehicleClasses: ['HEAVY_RAIL', 'RAIL'],
    corridorRegions: ['jakarta pusat', 'jakarta timur', 'kota bekasi', 'kota bogor', 'kota bandung', 'kota cirebon'],
    requiredEvidenceTokens: ['kai', 'kereta api indonesia', 'gambir', 'pasar senen'],
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
    licenseNote: TRANSIT_REGISTRY_LICENSE_NOTE,
    verificationGuidance: 'Memerlukan bukti layanan KA antarkota KAI, bukan KRL komuter lokal.',
  },
  {
    serviceId: 'pt_transjakarta',
    canonicalModeId: 'TRANSJAKARTA',
    name: 'TransJakarta',
    operator: 'PT Transportasi Jakarta',
    aliases: [
      'transjakarta',
      'trans jakarta',
      'tj',
      'busway',
      'transjakarta (busway koridor)',
      'koridor transjakarta',
    ],
    providerVehicleClasses: ['BUS'],
    corridorRegions: [
      'jakarta pusat',
      'jakarta barat',
      'jakarta selatan',
      'jakarta timur',
      'jakarta utara',
      'kota depok',
      'kota bekasi',
      'kota tangerang',
      'kota tangerang selatan',
    ],
    requiredEvidenceTokens: ['transjakarta', 'trans jakarta', 'busway', 'halte', 'koridor', 'tj'],
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
    licenseNote: TRANSIT_REGISTRY_LICENSE_NOTE,
    verificationGuidance:
      'Vehicle class BUS saja TIDAK membuktikan TransJakarta; wajib bukti agency/line/halte TransJakarta.',
  },
  {
    serviceId: 'tj_mikrotrans',
    canonicalModeId: 'MIKROTRANS',
    name: 'Mikrotrans',
    operator: 'PT Transportasi Jakarta (Layanan Mikrotrans)',
    aliases: ['mikrotrans', 'jak', 'mikrotrans jaklingko'],
    providerVehicleClasses: ['BUS', 'SHARE_TAXI'],
    corridorRegions: ['jakarta pusat', 'jakarta barat', 'jakarta selatan', 'jakarta timur', 'jakarta utara'],
    requiredEvidenceTokens: ['mikrotrans', 'jak', 'jaklingko', 'transjakarta'],
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
    licenseNote: TRANSIT_REGISTRY_LICENSE_NOTE,
    verificationGuidance:
      'Memerlukan bukti layanan Mikrotrans / kode rute JAK; tidak boleh disamakan dengan semua bus umum.',
  },
  {
    serviceId: 'jaklingko_integrasi',
    canonicalModeId: 'JAKLINGKO',
    name: 'JakLingko',
    operator: 'PT JakLingko Indonesia / Mitra Integrasi',
    aliases: ['jaklingko', 'jak lingko'],
    providerVehicleClasses: ['BUS', 'SHARE_TAXI'],
    corridorRegions: ['jakarta pusat', 'jakarta barat', 'jakarta selatan', 'jakarta timur', 'jakarta utara'],
    requiredEvidenceTokens: ['jaklingko', 'jak lingko', 'mikrotrans', 'jak'],
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
    licenseNote: TRANSIT_REGISTRY_LICENSE_NOTE,
    verificationGuidance: 'Memerlukan bukti rute/operator JakLingko atau Mikrotrans JAK.',
  },
  {
    serviceId: 'angkot_lokal',
    canonicalModeId: 'ANGKOT',
    name: 'Angkot / Angkutan Kota',
    operator: 'Operator Angkutan Kota Lokal',
    aliases: ['angkot', 'angkutan kota', 'angkot reguler', 'mikrolet', 'kwk', 'koasi'],
    providerVehicleClasses: ['SHARE_TAXI', 'BUS'],
    corridorRegions: [],
    requiredEvidenceTokens: ['angkot', 'mikrolet', 'kwk', 'koasi', 'angkutan kota'],
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
    licenseNote: TRANSIT_REGISTRY_LICENSE_NOTE,
    verificationGuidance:
      'Angkot tidak boleh otomatis disamakan dengan TransJakarta; jika Google Maps tidak memuat trayek angkot spesifik, tandai SERVICE_UNVERIFIED / PERLU_REVIEW.',
  },
  {
    serviceId: 'bus_umum_reguler',
    canonicalModeId: 'BUS_UMUM',
    name: 'Bus Umum / Bus Kota',
    operator: 'Operator Bus Reguler Jabodetabek',
    aliases: ['bus umum', 'bus kota', 'bis umum', 'bis kota', 'kopaja', 'mayasari', 'aptb', 'transjabodetabek', 'biskita', 'bis kita'],
    providerVehicleClasses: ['BUS'],
    corridorRegions: [],
    requiredEvidenceTokens: ['bus', 'mayasari', 'transjabodetabek', 'biskita', 'damri', 'ppd'],
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
    licenseNote: TRANSIT_REGISTRY_LICENSE_NOTE,
    verificationGuidance: 'Bus umum reguler dibedakan dari TransJakarta kecuali ada bukti operator spesifik.',
  },
  {
    serviceId: 'bus_antarkota_shuttle',
    canonicalModeId: 'BUS_ANTARKOTA',
    name: 'Bus Antarkota / Shuttle',
    operator: 'Operator Bus Antarkota / JR Connexion / Shuttle',
    aliases: ['bus antarkota', 'bus antar-kota', 'shuttle', 'jr connexion', 'jrc', 'trans jabodetabek', 'travel', 'damri'],
    providerVehicleClasses: ['BUS'],
    corridorRegions: [],
    requiredEvidenceTokens: ['jr connexion', 'shuttle', 'damri', 'primajasa', 'agra mas', 'sinar jaya', 'terminal'],
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
    licenseNote: TRANSIT_REGISTRY_LICENSE_NOTE,
    verificationGuidance: 'Memerlukan bukti layanan bus antarkota/shuttle atau terminal terkait.',
  },
];

export const VERIFIED_TRANSFER_EDGES: readonly VerifiedTransferEdge[] = [
  {
    edgeId: 'krl_tj_grogol',
    fromServiceId: 'kci_krl_commuter',
    toServiceId: 'pt_transjakarta',
    hubName: 'Stasiun Grogol / Halte Grogol 1-2 (Latumeten)',
    hubAliases: ['grogol', 'stasiun grogol', 'halte grogol', 'latumeten', 'grogol 1', 'grogol 2'],
    walkingConnectorMeters: 260,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'krl_tj_duri',
    fromServiceId: 'kci_krl_commuter',
    toServiceId: 'pt_transjakarta',
    hubName: 'Stasiun Duri / Halte Jembatan Besi',
    hubAliases: ['duri', 'stasiun duri'],
    walkingConnectorMeters: 420,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'krl_tj_tanah_abang',
    fromServiceId: 'kci_krl_commuter',
    toServiceId: 'pt_transjakarta',
    hubName: 'Stasiun Tanah Abang / Halte Tanah Abang',
    hubAliases: ['tanah abang', 'stasiun tanah abang'],
    walkingConnectorMeters: 220,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'krl_tj_sudirman',
    fromServiceId: 'kci_krl_commuter',
    toServiceId: 'pt_transjakarta',
    hubName: 'Kawasan Integrasi Dukuh Atas / Stasiun Sudirman',
    hubAliases: ['sudirman', 'dukuh atas', 'bni city', 'tosari'],
    walkingConnectorMeters: 280,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'krl_tj_juanda',
    fromServiceId: 'kci_krl_commuter',
    toServiceId: 'pt_transjakarta',
    hubName: 'Stasiun Juanda / Halte Juanda',
    hubAliases: ['juanda', 'stasiun juanda'],
    walkingConnectorMeters: 180,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'krl_tj_manggarai',
    fromServiceId: 'kci_krl_commuter',
    toServiceId: 'pt_transjakarta',
    hubName: 'Stasiun Manggarai / Halte Manggarai',
    hubAliases: ['manggarai', 'stasiun manggarai'],
    walkingConnectorMeters: 210,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'krl_tj_cawang',
    fromServiceId: 'kci_krl_commuter',
    toServiceId: 'pt_transjakarta',
    hubName: 'Stasiun Cawang / Halte Cikoko Stasiun Cawang',
    hubAliases: ['cawang', 'cikoko'],
    walkingConnectorMeters: 160,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'krl_mrt_dukuh_atas',
    fromServiceId: 'kci_krl_commuter',
    toServiceId: 'mrt_jakarta_ns',
    hubName: 'Simpul Integrasi Dukuh Atas (Stasiun Sudirman ↔ MRT Dukuh Atas BNI)',
    hubAliases: ['dukuh atas', 'sudirman', 'dukuh atas bni'],
    walkingConnectorMeters: 240,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'mrt_tj_bundaran_hi',
    fromServiceId: 'mrt_jakarta_ns',
    toServiceId: 'pt_transjakarta',
    hubName: 'Stasiun MRT Bundaran HI / Halte Bundaran HI Astra',
    hubAliases: ['bundaran hi', 'hi'],
    walkingConnectorMeters: 120,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'mrt_tj_cs',
    fromServiceId: 'mrt_jakarta_ns',
    toServiceId: 'pt_transjakarta',
    hubName: 'CSW ASEAN (MRT ASEAN ↔ Halte CSW TransJakarta)',
    hubAliases: ['csw', 'asean', 'blok m'],
    walkingConnectorMeters: 150,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'lrt_jabodebek_tj_dukuh_atas',
    fromServiceId: 'kai_lrt_jabodebek',
    toServiceId: 'pt_transjakarta',
    hubName: 'Stasiun LRT Dukuh Atas / Halte Dukuh Atas',
    hubAliases: ['dukuh atas', 'cawang', 'pancoran', 'kuningan'],
    walkingConnectorMeters: 220,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'lrt_jakarta_tj_velodrome',
    fromServiceId: 'lrt_jakarta',
    toServiceId: 'pt_transjakarta',
    hubName: 'Stasiun LRT Velodrome / Halte Pemuda Rawamangun',
    hubAliases: ['velodrome', 'rawamangun', 'pemuda'],
    walkingConnectorMeters: 170,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  // Directional public transport feeder -> trunk integration hubs (Mikrotrans/JakLingko/Angkot -> TransJakarta/KRL/MRT)
  // NOTE: Kept directional so outbound trunk -> unverified mikrotrans still triggers TRANSFER_BELUM_TERVERIFIKASI (MC-21).
  {
    edgeId: 'mikrotrans_tj_integrasi',
    fromServiceId: 'tj_mikrotrans',
    toServiceId: 'pt_transjakarta',
    hubName: 'Halte Integrasi TransJakarta / Mikrotrans JakLingko',
    hubAliases: [
      'halte transjakarta',
      'halte',
      'terminal',
      'kalideres',
      'rawa buaya',
      'puri beta',
      'lebak bulus',
      'blok m',
      'depok',
      'bekasi',
      'rawamangun',
      'kampung rambutan',
      'kelapa gading',
      'cawang',
      'pluit',
      'bsd',
      'grogol',
      'harmoni',
    ],
    walkingConnectorMeters: 90,
    directionalOnly: true,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'jaklingko_tj_integrasi',
    fromServiceId: 'jaklingko_integrasi',
    toServiceId: 'pt_transjakarta',
    hubName: 'Halte Integrasi TransJakarta / JakLingko',
    hubAliases: ['halte transjakarta', 'halte', 'terminal', 'kalideres', 'lebak bulus', 'blok m', 'cawang', 'grogol'],
    walkingConnectorMeters: 90,
    directionalOnly: true,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'angkot_tj_integrasi',
    fromServiceId: 'angkot_lokal',
    toServiceId: 'pt_transjakarta',
    hubName: 'Halte / Terminal Integrasi TransJakarta',
    hubAliases: ['halte transjakarta', 'halte', 'terminal', 'kalideres', 'lebak bulus', 'blok m', 'depok', 'bekasi', 'kampung rambutan', 'bsd', 'cawang'],
    walkingConnectorMeters: 140,
    directionalOnly: true,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'mikrotrans_krl_integrasi',
    fromServiceId: 'tj_mikrotrans',
    toServiceId: 'kci_krl_commuter',
    hubName: 'Stasiun KRL Integrasi JakLingko / Mikrotrans',
    hubAliases: ['stasiun krl', 'stasiun', 'bogor', 'bojong gede', 'depok', 'universitas indonesia', 'pasar minggu', 'bekasi', 'cakung', 'rawa buntu', 'sudimara', 'tangerang', 'poris', 'kalideres', 'taman kota', 'tanjung priok', 'manggarai', 'grogol', 'tanah abang'],
    walkingConnectorMeters: 120,
    directionalOnly: true,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'jaklingko_krl_integrasi',
    fromServiceId: 'jaklingko_integrasi',
    toServiceId: 'kci_krl_commuter',
    hubName: 'Stasiun KRL Integrasi JakLingko',
    hubAliases: ['stasiun krl', 'stasiun', 'pasar minggu', 'manggarai', 'kalideres', 'taman kota', 'grogol', 'tanah abang', 'cakung'],
    walkingConnectorMeters: 120,
    directionalOnly: true,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'angkot_krl_integrasi',
    fromServiceId: 'angkot_lokal',
    toServiceId: 'kci_krl_commuter',
    hubName: 'Stasiun KRL Akses Angkot',
    hubAliases: ['stasiun krl', 'stasiun', 'bogor', 'depok', 'bekasi', 'tangerang', 'sudimara', 'rawa buntu', 'pasar minggu', 'manggarai'],
    walkingConnectorMeters: 150,
    directionalOnly: true,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'mikrotrans_mrt_integrasi',
    fromServiceId: 'tj_mikrotrans',
    toServiceId: 'mrt_jakarta_ns',
    hubName: 'Stasiun MRT Integrasi JakLingko / Mikrotrans',
    hubAliases: ['stasiun mrt', 'lebak bulus', 'fatmawati', 'blok m', 'senayan', 'dukuh atas'],
    walkingConnectorMeters: 120,
    directionalOnly: true,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'jaklingko_mrt_integrasi',
    fromServiceId: 'jaklingko_integrasi',
    toServiceId: 'mrt_jakarta_ns',
    hubName: 'Stasiun MRT Integrasi JakLingko',
    hubAliases: ['stasiun mrt', 'lebak bulus', 'fatmawati', 'blok m', 'senayan', 'dukuh atas'],
    walkingConnectorMeters: 120,
    directionalOnly: true,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
  {
    edgeId: 'angkot_mrt_integrasi',
    fromServiceId: 'angkot_lokal',
    toServiceId: 'mrt_jakarta_ns',
    hubName: 'Stasiun MRT Akses Angkot',
    hubAliases: ['stasiun mrt', 'lebak bulus', 'fatmawati', 'blok m'],
    walkingConnectorMeters: 160,
    directionalOnly: true,
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
  },
];

export function getTransitServiceByCanonicalMode(
  modeId: CanonicalModeId
): TransitServiceDefinition | null {
  return TRANSIT_SERVICE_REGISTRY.find((svc) => svc.canonicalModeId === modeId) ?? null;
}

export function getTransitServiceById(serviceId: string): TransitServiceDefinition | null {
  return TRANSIT_SERVICE_REGISTRY.find((svc) => svc.serviceId === serviceId) ?? null;
}

/**
 * Strict service evidence verification (Chunk 03 §4 & Chunk 04 §4):
 * Generic vehicle class BUS never proves TransJakarta;
 * Generic vehicle class RAIL never proves KRL Commuter Line;
 * LRT Jakarta never matches LRT Jabodebek.
 */
export function verifyTransitServiceEvidence(params: {
  expectedModeId: CanonicalModeId;
  observedSteps: Array<{
    travelMode: string;
    vehicleType?: string;
    agencyName?: string;
    lineName?: string;
    lineShortName?: string;
    departureStop?: string;
    arrivalStop?: string;
  }>;
}): {
  verified: boolean;
  status: 'VERIFIED' | 'SERVICE_UNVERIFIED' | 'NOT_APPLICABLE';
  observedAgency: string | null;
  observedLine: string | null;
  reason: string;
} {
  const service = getTransitServiceByCanonicalMode(params.expectedModeId);
  if (!service) {
    return {
      verified: true,
      status: 'NOT_APPLICABLE',
      observedAgency: null,
      observedLine: null,
      reason: 'Moda non-transit spesifik; tidak memerlukan verifikasi operator transit.',
    };
  }

  const transitSteps = params.observedSteps.filter((s) => s.travelMode === 'TRANSIT');
  if (transitSteps.length === 0) {
    return {
      verified: false,
      status: 'SERVICE_UNVERIFIED',
      observedAgency: null,
      observedLine: null,
      reason: `Tidak ditemukan step TRANSIT dari provider untuk membuktikan layanan ${service.name}.`,
    };
  }

  const combinedEvidenceText = transitSteps
    .map((s) =>
      [s.agencyName, s.lineName, s.lineShortName, s.departureStop, s.arrivalStop]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
    )
    .join(' | ');

  const firstStep = transitSteps[0];
  const observedAgency = firstStep.agencyName || null;
  const observedLine = firstStep.lineName || firstStep.lineShortName || null;

  // Cross-service conflict guards (strictly separate KRL vs MRT vs LRT Jakarta vs LRT Jabodebek)
  if (
    params.expectedModeId === 'LRT_JAKARTA' &&
    combinedEvidenceText.includes('jabodebek')
  ) {
    return {
      verified: false,
      status: 'SERVICE_UNVERIFIED',
      observedAgency,
      observedLine,
      reason:
        'Provider mengembalikan LRT Jabodebek, bukan LRT Jakarta (operator & koridor berbeda).',
    };
  }
  if (
    params.expectedModeId === 'LRT_JABODEBEK' &&
    combinedEvidenceText.includes('lrt jakarta')
  ) {
    return {
      verified: false,
      status: 'SERVICE_UNVERIFIED',
      observedAgency,
      observedLine,
      reason:
        'Provider mengembalikan LRT Jakarta, bukan LRT Jabodebek (operator & koridor berbeda).',
    };
  }
  if (
    params.expectedModeId === 'KRL_COMMUTER' &&
    (combinedEvidenceText.includes('mrt jakarta') || combinedEvidenceText.includes('lrt'))
  ) {
    return {
      verified: false,
      status: 'SERVICE_UNVERIFIED',
      observedAgency,
      observedLine,
      reason: 'Provider mengembalikan MRT/LRT, bukan KRL Commuter Line.',
    };
  }
  if (
    params.expectedModeId === 'TRANSJAKARTA' &&
    (combinedEvidenceText.includes('angkot') || combinedEvidenceText.includes('mayasari'))
  ) {
    return {
      verified: false,
      status: 'SERVICE_UNVERIFIED',
      observedAgency,
      observedLine,
      reason: 'Provider mengembalikan bus umum/angkot, bukan TransJakarta.',
    };
  }

  // Must have concrete operator/line/stop evidence tokens — vehicleType BUS or RAIL alone is NOT sufficient!
  const matchedToken = service.requiredEvidenceTokens.find((token) =>
    combinedEvidenceText.includes(token.toLowerCase())
  );

  if (!matchedToken) {
    const vehicleTypes = transitSteps
      .map((s) => s.vehicleType || 'UNKNOWN')
      .join(', ');
    return {
      verified: false,
      status: 'SERVICE_UNVERIFIED',
      observedAgency,
      observedLine,
      reason: `Bukti provider hanya memuat vehicle class (${vehicleTypes}) tanpa bukti operator/jalur resmi ${service.name}. ${service.verificationGuidance}`,
    };
  }

  return {
    verified: true,
    status: 'VERIFIED',
    observedAgency,
    observedLine,
    reason: `Layanan ${service.name} (${service.operator}) terverifikasi melalui bukti "${matchedToken}" (${TRANSIT_REGISTRY_VERSION}).`,
  };
}

/**
 * Verifies whether a transfer between two sequential segments is backed by
 * real network interchange evidence. Never invents transfers.
 */
export function verifyInterSegmentTransfer(params: {
  fromModeId: CanonicalModeId;
  toModeId: CanonicalModeId;
  transferHubName?: string | null;
  fromIsTransit: boolean;
  toIsTransit: boolean;
}): {
  verified: boolean;
  status: 'VERIFIED_TRANSFER' | 'TRANSFER_BELUM_TERVERIFIKASI' | 'NOT_APPLICABLE';
  hubName: string | null;
  walkingConnectorMeters: number | null;
  reason: string;
} {
  // Transit <-> Road/Walk access/egress transfer (e.g., KRL -> Ojol or Ojol -> KRL):
  // Requires a concrete station/halte transfer point (never invented).
  if (params.fromIsTransit !== params.toIsTransit) {
    const hub = (params.transferHubName || '').trim();
    if (!hub) {
      return {
        verified: false,
        status: 'TRANSFER_BELUM_TERVERIFIKASI',
        hubName: null,
        walkingConnectorMeters: null,
        reason:
          'Titik transfer/stasiun/halte perantara antara segmen transit dan segmen jalan belum terverifikasi.',
      };
    }
    return {
      verified: true,
      status: 'VERIFIED_TRANSFER',
      hubName: hub,
      walkingConnectorMeters: 0,
      reason: `Titik transfer terverifikasi di ${hub} sebagai simpul akses/egress antar-segmen.`,
    };
  }

  // Non-transit to non-transit (e.g. Motor -> Mobil): needs explicit handover hub
  if (!params.fromIsTransit && !params.toIsTransit) {
    const hub = (params.transferHubName || '').trim();
    if (!hub) {
      return {
        verified: false,
        status: 'TRANSFER_BELUM_TERVERIFIKASI',
        hubName: null,
        walkingConnectorMeters: null,
        reason: 'Titik pergantian antar-moda jalan belum ditentukan secara terverifikasi.',
      };
    }
    return {
      verified: true,
      status: 'VERIFIED_TRANSFER',
      hubName: hub,
      walkingConnectorMeters: 0,
      reason: `Titik pergantian moda terverifikasi di ${hub}.`,
    };
  }

  // Transit <-> Transit: must match an official interchange in VERIFIED_TRANSFER_EDGES
  const fromSvc = getTransitServiceByCanonicalMode(params.fromModeId)?.serviceId;
  const toSvc = getTransitServiceByCanonicalMode(params.toModeId)?.serviceId;
  const hubNorm = (params.transferHubName || '').trim().toLowerCase();

  if (!fromSvc || !toSvc) {
    return {
      verified: false,
      status: 'TRANSFER_BELUM_TERVERIFIKASI',
      hubName: params.transferHubName || null,
      walkingConnectorMeters: null,
      reason: 'Identitas layanan transit pada salah satu segmen belum terpetakan ke registri resmi.',
    };
  }

  if (fromSvc === toSvc) {
    if (!hubNorm) {
      return {
        verified: false,
        status: 'TRANSFER_BELUM_TERVERIFIKASI',
        hubName: null,
        walkingConnectorMeters: null,
        reason: 'Transit antar-jalur pada operator yang sama memerlukan titik stasiun/halte transit yang jelas.',
      };
    }
    return {
      verified: true,
      status: 'VERIFIED_TRANSFER',
      hubName: params.transferHubName || null,
      walkingConnectorMeters: 120,
      reason: `Transfer intra-jaringan terverifikasi pada ${params.transferHubName}.`,
    };
  }

  const matchingEdges = VERIFIED_TRANSFER_EDGES.filter(
    (e) =>
      (e.fromServiceId === fromSvc && e.toServiceId === toSvc) ||
      (!e.directionalOnly && e.fromServiceId === toSvc && e.toServiceId === fromSvc)
  );

  if (matchingEdges.length === 0) {
    return {
      verified: false,
      status: 'TRANSFER_BELUM_TERVERIFIKASI',
      hubName: params.transferHubName || null,
      walkingConnectorMeters: null,
      reason: `Tidak ada bukti koneksi transfer resmi antara ${params.fromModeId} dan ${params.toModeId} dalam registri (${TRANSIT_REGISTRY_UPDATED_AT}).`,
    };
  }

  if (!hubNorm) {
    return {
      verified: false,
      status: 'TRANSFER_BELUM_TERVERIFIKASI',
      hubName: null,
      walkingConnectorMeters: null,
      reason:
        'Simpul transfer aktual belum dikonfirmasi; aplikasi tidak mengarang titik transfer meski ada beberapa simpul potensial.',
    };
  }

  const matched = matchingEdges.find(
    (e) =>
      e.hubName.toLowerCase().includes(hubNorm) ||
      e.hubAliases.some((alias) => hubNorm.includes(alias) || alias.includes(hubNorm))
  );

  if (!matched) {
    return {
      verified: false,
      status: 'TRANSFER_BELUM_TERVERIFIKASI',
      hubName: params.transferHubName || null,
      walkingConnectorMeters: null,
      reason: `Titik transfer "${params.transferHubName}" tidak cocok dengan simpul integrasi resmi antara ${params.fromModeId} dan ${params.toModeId}.`,
    };
  }

  const resolvedHubLabel =
    matched.directionalOnly && (params.transferHubName || '').trim()
      ? params.transferHubName!.trim()
      : matched.hubName;

  return {
    verified: true,
    status: 'VERIFIED_TRANSFER',
    hubName: resolvedHubLabel,
    walkingConnectorMeters: matched.walkingConnectorMeters,
    reason: `Koneksi transfer terverifikasi di ${resolvedHubLabel} (${matched.source}, ${matched.updatedAt}).`,
  };
}

/**
 * Determines which public transit services have verified corridor evidence
 * for a given validated city/subdistrict (never assumes entire Kabupaten Bogor has KRL).
 */
const KRL_CORRIDOR_SUBDISTRICTS = new Set([
  'bogor tengah',
  'bogor barat',
  'bogor utara',
  'bogor selatan',
  'bogor timur',
  'tanah sareal',
  'bojong gede',
  'bojonggede',
  'cibinong',
  'citayam',
  'parung panjang',
  'tenjo',
  'cicayur',
  'cisauk',
  'pancoran mas',
  'beji',
  'sukmajaya',
  'cipayung',
  'bekasi barat',
  'bekasi timur',
  'bekasi selatan',
  'bekasi utara',
  'tambun selatan',
  'cibitung',
  'cikarang utara',
  'cikarang barat',
  'tangerang',
  'batuceper',
  'kalideres',
  'cengkareng',
  'grogol petamburan',
  'tambora',
  'palmerah',
  'tanah abang',
  'serpong',
  'ciputat',
  'pondok aren',
  'kebayoran lama',
  'pasar minggu',
  'tebet',
  'jagakarsa',
  'jatinegara',
  'cakung',
  'senen',
  'kemayoran',
  'sawah besar',
  'gambir',
  'tanjung priok',
]);

export function getAvailableTransitServicesForRegion(params: {
  kecamatan: string;
  kotaKabupaten: string;
}): Array<{service: TransitServiceDefinition; evidenceNote: string}> {
  const kec = params.kecamatan.trim().toLowerCase();
  const kota = params.kotaKabupaten.trim().toLowerCase();
  const results: Array<{service: TransitServiceDefinition; evidenceNote: string}> = [];

  const isDkiJakarta =
    kota.includes('jakarta pusat') ||
    kota.includes('jakarta barat') ||
    kota.includes('jakarta selatan') ||
    kota.includes('jakarta timur') ||
    kota.includes('jakarta utara') ||
    kota === 'dki jakarta';

  const krlSvc = getTransitServiceByCanonicalMode('KRL_COMMUTER');
  const tjSvc = getTransitServiceByCanonicalMode('TRANSJAKARTA');
  const mrtSvc = getTransitServiceByCanonicalMode('MRT_JAKARTA');
  const lrtJabodebekSvc = getTransitServiceByCanonicalMode('LRT_JABODEBEK');
  const busUmumSvc = getTransitServiceByCanonicalMode('BUS_UMUM');

  // KRL: only if subdistrict is on verified KRL corridor OR city core (NOT entire Kabupaten Bogor blindly!)
  const hasKrlEvidence =
    (kec && KRL_CORRIDOR_SUBDISTRICTS.has(kec)) ||
    kota === 'kota bogor' ||
    kota === 'kota depok' ||
    kota === 'kota bekasi' ||
    kota === 'kota tangerang' ||
    isDkiJakarta;

  if (krlSvc && hasKrlEvidence) {
    results.push({
      service: krlSvc,
      evidenceNote: kec
        ? `Kecamatan ${params.kecamatan} berada pada koridor layanan KRL Commuter Line.`
        : `Wilayah inti ${params.kotaKabupaten} dilayani koridor KRL Commuter Line.`,
    });
  }

  if (tjSvc && (isDkiJakarta || kota === 'kota depok' || kota === 'kota bekasi' || kota === 'kota tangerang' || kota === 'kota tangerang selatan')) {
    results.push({
      service: tjSvc,
      evidenceNote: `Koridor TransJakarta / TransJabodetabek melayani akses wilayah ${params.kotaKabupaten}.`,
    });
  }

  if (mrtSvc && (kota.includes('jakarta selatan') || kota.includes('jakarta pusat'))) {
    results.push({
      service: mrtSvc,
      evidenceNote: `Koridor MRT Jakarta Utara-Selatan beroperasi pada wilayah ${params.kotaKabupaten}.`,
    });
  }

  if (lrtJabodebekSvc && (kota.includes('jakarta timur') || kota.includes('jakarta selatan') || kota === 'kota bekasi' || kec === 'cimanggis' || kec === 'tapos')) {
    results.push({
      service: lrtJabodebekSvc,
      evidenceNote: `Koridor LRT Jabodebek melayani akses sekitar ${params.kotaKabupaten}.`,
    });
  }

  if (results.length === 0 && busUmumSvc && kota) {
    results.push({
      service: busUmumSvc,
      evidenceNote: `Tidak ada bukti akses rel langsung pada ${params.kecamatan || params.kotaKabupaten}; gunakan evaluasi layanan angkutan umum/bus yang tersedia dari provider.`,
    });
  }

  return results;
}
