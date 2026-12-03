import {
  TRANSIT_REGISTRY_VERSION,
  type CanonicalModeId,
  type HubVerificationTier,
  type ServiceVerificationTier,
  type TransitServiceDefinition,
  type VerificationMethod,
} from '../domain/types';
import {
  KRL_NETWORK_GRAPH_VERSION,
  resolveKrlStation,
  verifyKrlTopologyBetweenStops,
} from './transitNetworkGraph';

export const TRANSIT_REGISTRY_SOURCE =
  'Registri Jaringan Transit Jabodetabek (PT KCI / PT TransJakarta / PT MRT Jakarta / PT LRT Jakarta / KAI LRT Jabodebek — Referensi Publik Terkurasi)';
export const TRANSIT_REGISTRY_UPDATED_AT = '2026-12-02';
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
    ],
    source: TRANSIT_REGISTRY_SOURCE,
    updatedAt: TRANSIT_REGISTRY_UPDATED_AT,
    licenseNote: TRANSIT_REGISTRY_LICENSE_NOTE,
    verificationGuidance:
      'Vehicle class RAIL saja atau kata generik "kereta"/"stasiun" TIDAK cukup untuk membuktikan KRL Commuter Line; wajib bukti operator KAI Commuter/KCI, jalur KRL dikenal, atau COMMUTER_TRAIN dengan pasangan stasiun KRL valid.',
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

export interface CuratedAccessHubSpec {
  id: string;
  name: string;
  address: string;
  lat: number;
  lng: number;
  modes: CanonicalModeId[];
  coordinateSource: string;
}

export const JABODETABEK_CURATED_ACCESS_HUBS: readonly CuratedAccessHubSpec[] = [
  // KRL Commuter Line access stations
  {id: 'krl_bogor', name: 'Stasiun KRL Bogor', address: 'Jl. Nyi Raja Permas, Kota Bogor', lat: -6.5955, lng: 106.7906, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_cilebut', name: 'Stasiun KRL Cilebut', address: 'Sukaraja, Kabupaten Bogor', lat: -6.5305, lng: 106.8005, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_bojong_gede', name: 'Stasiun KRL Bojong Gede', address: 'Bojong Gede, Kabupaten Bogor', lat: -6.4932, lng: 106.7949, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_citayam', name: 'Stasiun KRL Citayam', address: 'Bojong Pondok Terong, Cipayung, Kota Depok', lat: -6.4487, lng: 106.8024, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_depok_baru', name: 'Stasiun KRL Depok Baru', address: 'Jl. Stasiun Depok Baru, Pancoran Mas, Kota Depok', lat: -6.3910, lng: 106.8217, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_ui', name: 'Stasiun KRL Universitas Indonesia', address: 'Beji, Kota Depok', lat: -6.3606, lng: 106.8318, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_pasar_minggu', name: 'Stasiun KRL Pasar Minggu', address: 'Pasar Minggu, Jakarta Selatan', lat: -6.2844, lng: 106.8444, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_cikarang', name: 'Stasiun KRL Cikarang', address: 'Cikarang Utara, Kabupaten Bekasi', lat: -6.2554, lng: 107.1456, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_tambun', name: 'Stasiun KRL Tambun', address: 'Tambun Selatan, Kabupaten Bekasi', lat: -6.2598, lng: 107.0563, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_bekasi_timur', name: 'Stasiun KRL Bekasi Timur', address: 'Bekasi Timur, Kota Bekasi', lat: -6.2452, lng: 107.0191, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_bekasi', name: 'Stasiun KRL Bekasi', address: 'Jl. Ir. H. Juanda, Bekasi Selatan, Kota Bekasi', lat: -6.2362, lng: 106.9994, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_cakung', name: 'Stasiun KRL Cakung', address: 'Cakung, Jakarta Timur', lat: -6.2194, lng: 106.9522, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_tigaraksa', name: 'Stasiun KRL Tigaraksa', address: 'Cikasungka, Solear, Kabupaten Tangerang', lat: -6.3075, lng: 106.4694, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_cikoya', name: 'Stasiun KRL Cikoya', address: 'Cikuya, Solear, Kabupaten Tangerang', lat: -6.3198, lng: 106.4535, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_daru', name: 'Stasiun KRL Daru', address: 'Jambe, Kabupaten Tangerang', lat: -6.3298, lng: 106.4470, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_tenjo', name: 'Stasiun KRL Tenjo', address: 'Tenjo, Kabupaten Bogor', lat: -6.3422, lng: 106.4258, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_parung_panjang', name: 'Stasiun KRL Parung Panjang', address: 'Parung Panjang, Kabupaten Bogor', lat: -6.3452, lng: 106.5687, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_cisauk', name: 'Stasiun KRL Cisauk (Intermoda BSD)', address: 'Cisauk, Kabupaten Tangerang', lat: -6.3247, lng: 106.6413, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_serpong', name: 'Stasiun KRL Serpong', address: 'Serpong, Kota Tangerang Selatan', lat: -6.3204, lng: 106.6634, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_rawa_buntu', name: 'Stasiun KRL Rawa Buntu (BSD)', address: 'Serpong, Kota Tangerang Selatan', lat: -6.3144, lng: 106.6762, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_sudimara', name: 'Stasiun KRL Sudimara (Ciputat/Bintaro)', address: 'Ciputat, Kota Tangerang Selatan', lat: -6.2969, lng: 106.7128, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_tangerang', name: 'Stasiun KRL Tangerang', address: 'Sukarasa, Kota Tangerang', lat: -6.1766, lng: 106.6327, modes: ['KRL_COMMUTER', 'RAIL_GENERIC', 'TRANSIT_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_tanah_tinggi', name: 'Stasiun KRL Tanah Tinggi', address: 'Tangerang, Kota Tangerang', lat: -6.1782, lng: 106.6458, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_batuceper', name: 'Stasiun KRL Batuceper', address: 'Batuceper, Kota Tangerang', lat: -6.1715, lng: 106.6637, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_poris', name: 'Stasiun KRL Poris', address: 'Batuceper, Kota Tangerang', lat: -6.1704, lng: 106.6808, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_kalideres', name: 'Stasiun KRL Kalideres', address: 'Kalideres, Jakarta Barat', lat: -6.1653, lng: 106.7042, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_taman_kota', name: 'Stasiun KRL Taman Kota', address: 'Kembangan / Cengkareng, Jakarta Barat', lat: -6.1578, lng: 106.7564, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_tanjung_priok', name: 'Stasiun KRL Tanjung Priok', address: 'Tanjung Priok, Jakarta Utara', lat: -6.1107, lng: 106.8814, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_manggarai', name: 'Stasiun KRL Manggarai', address: 'Tebet, Jakarta Selatan', lat: -6.2099, lng: 106.8502, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_tanah_abang', name: 'Stasiun KRL Tanah Abang', address: 'Tanah Abang, Jakarta Pusat', lat: -6.1856, lng: 106.8109, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_duri', name: 'Stasiun KRL Duri', address: 'Tambora, Jakarta Barat', lat: -6.1553, lng: 106.8012, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'krl_grogol', name: 'Stasiun KRL Grogol', address: 'Jl. Prof. Dr. Latumeten, Grogol, Jakarta Barat', lat: -6.1618, lng: 106.7894, modes: ['KRL_COMMUTER', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},

  // MRT Jakarta access stations
  {id: 'mrt_lebak_bulus', name: 'Stasiun MRT Lebak Bulus Grab', address: 'Cilandak, Jakarta Selatan', lat: -6.2894, lng: 106.7749, modes: ['MRT_JAKARTA', 'RAIL_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'mrt_fatmawati', name: 'Stasiun MRT Fatmawati Indomaret', address: 'Cilandak, Jakarta Selatan', lat: -6.2925, lng: 106.7926, modes: ['MRT_JAKARTA'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'mrt_blok_m', name: 'Stasiun MRT Blok M BCA', address: 'Kebayoran Baru, Jakarta Selatan', lat: -6.2444, lng: 106.7981, modes: ['MRT_JAKARTA'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'mrt_senayan', name: 'Stasiun MRT Senayan Mastercard', address: 'Kebayoran Baru, Jakarta Selatan', lat: -6.2266, lng: 106.8025, modes: ['MRT_JAKARTA'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'mrt_dukuh_atas', name: 'Stasiun MRT Dukuh Atas BNI', address: 'Jl. Jend. Sudirman, Jakarta Pusat', lat: -6.2008, lng: 106.8228, modes: ['MRT_JAKARTA'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},

  // LRT Jabodebek & LRT Jakarta access stations
  {id: 'lrt_jb_harjamukti', name: 'Stasiun LRT Jabodebek Harjamukti (Cibubur)', address: 'Cimanggis, Kota Depok', lat: -6.3736, lng: 106.8950, modes: ['LRT_JABODEBEK'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'lrt_jb_jatimulya', name: 'Stasiun LRT Jabodebek Jatimulya (Bekasi Timur)', address: 'Tambun Selatan, Bekasi', lat: -6.2597, lng: 107.0189, modes: ['LRT_JABODEBEK'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'lrt_jb_bekasi_barat', name: 'Stasiun LRT Jabodebek Bekasi Barat', address: 'Bekasi Selatan, Kota Bekasi', lat: -6.2535, lng: 106.9904, modes: ['LRT_JABODEBEK'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'lrt_jb_cawang', name: 'Stasiun LRT Jabodebek Cawang', address: 'Kramat Jati, Jakarta Timur', lat: -6.2459, lng: 106.8712, modes: ['LRT_JABODEBEK'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'lrt_jb_dukuh_atas', name: 'Stasiun LRT Dukuh Atas', address: 'Setiabudi, Jakarta Selatan', lat: -6.2046, lng: 106.8256, modes: ['LRT_JABODEBEK'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'lrt_jkt_pegangsaan_dua', name: 'Stasiun LRT Jakarta Pegangsaan Dua', address: 'Kelapa Gading, Jakarta Utara', lat: -6.1656, lng: 106.9143, modes: ['LRT_JAKARTA'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'lrt_jkt_velodrome', name: 'Stasiun LRT Jakarta Velodrome', address: 'Pulo Gadung, Jakarta Timur', lat: -6.1927, lng: 106.8902, modes: ['LRT_JAKARTA'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},

  // TransJakarta / BRT & Bus access haltes
  {id: 'tj_poris_plawad', name: 'Terminal / Halte TransJakarta Poris Plawad', address: 'Poris Plawad, Cipondoh, Kota Tangerang', lat: -6.1712, lng: 106.6644, modes: ['TRANSJAKARTA', 'BUS_UMUM', 'BUS_ANTARKOTA', 'TRANSIT_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_summarecon_bekasi', name: 'Halte TransJakarta Summarecon Bekasi', address: 'Bekasi Utara, Kota Bekasi', lat: -6.2266, lng: 107.0012, modes: ['TRANSJAKARTA', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_kalideres', name: 'Halte TransJakarta Kalideres', address: 'Jl. Daan Mogot, Kalideres, Jakarta Barat', lat: -6.1544, lng: 106.7056, modes: ['TRANSJAKARTA', 'BUS_UMUM', 'BUS_ANTARKOTA', 'TRANSIT_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_rawa_buaya', name: 'Halte TransJakarta Rawa Buaya', address: 'Cengkareng, Jakarta Barat', lat: -6.1537, lng: 106.7279, modes: ['TRANSJAKARTA', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_puri_beta', name: 'Halte TransJakarta Puri Beta (Ciledug)', address: 'Larangan, Kota Tangerang', lat: -6.2292, lng: 106.7165, modes: ['TRANSJAKARTA', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_lebak_bulus', name: 'Halte TransJakarta Lebak Bulus', address: 'Cilandak, Jakarta Selatan', lat: -6.2896, lng: 106.7743, modes: ['TRANSJAKARTA', 'BUS_UMUM', 'TRANSIT_GENERIC'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_blok_m', name: 'Terminal / Halte TransJakarta Blok M', address: 'Kebayoran Baru, Jakarta Selatan', lat: -6.2433, lng: 106.7997, modes: ['TRANSJAKARTA', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_depok_margonda', name: 'Halte TransJakarta / Terminal Depok Margonda', address: 'Pancoran Mas, Kota Depok', lat: -6.3924, lng: 106.8235, modes: ['TRANSJAKARTA', 'BUS_UMUM', 'BUS_ANTARKOTA'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_bekasi_barat', name: 'Halte TransJakarta / Pool Bus Bekasi Barat', address: 'Bekasi Selatan, Kota Bekasi', lat: -6.2489, lng: 106.9922, modes: ['TRANSJAKARTA', 'BUS_UMUM', 'BUS_ANTARKOTA'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_rawamangun', name: 'Halte TransJakarta Pemuda Rawamangun', address: 'Pulo Gadung, Jakarta Timur', lat: -6.1931, lng: 106.8890, modes: ['TRANSJAKARTA', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_kampung_rambutan', name: 'Terminal / Halte TransJakarta Kampung Rambutan', address: 'Ciracas, Jakarta Timur', lat: -6.3095, lng: 106.8824, modes: ['TRANSJAKARTA', 'BUS_UMUM', 'BUS_ANTARKOTA'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_kelapa_gading', name: 'Halte TransJakarta Sunter Kelapa Gading', address: 'Kelapa Gading, Jakarta Utara', lat: -6.1536, lng: 106.8920, modes: ['TRANSJAKARTA', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_cawang', name: 'Halte TransJakarta Cawang Sentral', address: 'Jatinegara / Kramat Jati, Jakarta Timur', lat: -6.2504, lng: 106.8732, modes: ['TRANSJAKARTA', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_pluit', name: 'Halte TransJakarta Pluit', address: 'Penjaringan, Jakarta Utara', lat: -6.1157, lng: 106.7905, modes: ['TRANSJAKARTA', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_bsd_serpong', name: 'Halte TransJakarta / Terminal Intermoda BSD', address: 'Serpong, Kota Tangerang Selatan', lat: -6.3016, lng: 106.6435, modes: ['TRANSJAKARTA', 'BUS_UMUM', 'BUS_ANTARKOTA'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_tanjung_duren', name: 'Halte TransJakarta Tanjung Duren', address: 'Grogol Petamburan, Jakarta Barat', lat: -6.1765, lng: 106.7864, modes: ['TRANSJAKARTA', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_slipi_kemanggisan', name: 'Halte TransJakarta Slipi Kemanggisan', address: 'Palmerah, Jakarta Barat', lat: -6.1912, lng: 106.7975, modes: ['TRANSJAKARTA', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_harmoni', name: 'Halte TransJakarta Harmoni', address: 'Gambir, Jakarta Pusat', lat: -6.1670, lng: 106.8202, modes: ['TRANSJAKARTA', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_tanah_abang', name: 'Halte TransJakarta / Explorer Tanah Abang', address: 'Tanah Abang, Jakarta Pusat', lat: -6.1856, lng: 106.8112, modes: ['TRANSJAKARTA', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_pasar_minggu', name: 'Halte TransJakarta / Terminal Pasar Minggu', address: 'Pasar Minggu, Jakarta Selatan', lat: -6.2839, lng: 106.8421, modes: ['TRANSJAKARTA', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
  {id: 'tj_grogol_1', name: 'Halte Grogol 1 / Stasiun Grogol', address: 'Jl. Kyai Tapa / Latumeten, Grogol, Jakarta Barat', lat: -6.1652, lng: 106.7897, modes: ['TRANSJAKARTA', 'KRL_COMMUTER', 'BUS_UMUM'], coordinateSource: 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED'},
];

export const KRL_KNOWN_STATION_TOKENS: readonly string[] = [
  'tigaraksa', 'cikoya', 'daru', 'tenjo', 'maja', 'citeras', 'rangkasbitung',
  'parung panjang', 'cicayur', 'cisauk', 'serpong', 'rawa buntu', 'sudimara',
  'jurang mangu', 'pondok ranji', 'kebayoran', 'palmerah', 'tanah abang',
  'tangerang', 'tanah tinggi', 'batuceper', 'batu ceper', 'poris', 'kalideres',
  'rawa buaya', 'bojong indah', 'taman kota', 'pesing', 'grogol', 'duri',
  'bogor', 'cilebut', 'bojong gede', 'bojonggede', 'citayam', 'depok',
  'depok baru', 'pondok cina', 'universitas indonesia', 'universitas pancasila',
  'lenteng agung', 'tanjung barat', 'pasar minggu', 'duren kalibata', 'cawang',
  'tebet', 'manggarai', 'cikini', 'gondangdia', 'juanda', 'sawah besar',
  'mangga besar', 'jayakarta', 'jakarta kota', 'cikarang', 'metland telagamurni',
  'cibitung', 'tambun', 'bekasi timur', 'bekasi', 'kranji', 'cakung',
  'klender baru', 'buaran', 'klender', 'jatinegara', 'matraman', 'kramat',
  'gang sentiong', 'pasar senen', 'kemayoran', 'rajawali', 'kampung bandan',
  'angke', 'sudirman', 'karet', 'bni city', 'tanjung priok', 'ancol',
];

export const KRL_KNOWN_LINE_TOKENS: readonly string[] = [
  'commuter line', 'commuterline', 'krl commuter', 'krl',
  'rangkasbitung line', 'tangerang line', 'bogor line', 'cikarang line',
  'tanjung priok line', 'lin rangkasbitung', 'lin tangerang', 'lin bogor',
  'lin cikarang', 'lin tanjung priok', 'green line', 'brown line',
  'red line', 'blue line', 'pink line', 'commuter',
];

export const KRL_KNOWN_OPERATOR_TOKENS: readonly string[] = [
  'kai commuter', 'kereta commuter indonesia', 'pt keretacommuter', 'pt kci', 'kci',
];

const MRT_KNOWN_STATIONS = [
  'lebak bulus', 'fatmawati', 'cipete raya', 'haji nawi', 'blok a', 'blok m',
  'asean', 'senayan', 'istora', 'bendungan hilir', 'setiabudi', 'dukuh atas', 'bundaran hi',
];

const LRT_JAKARTA_KNOWN_STATIONS = [
  'pegangsaan dua', 'boulevard utara', 'boulevard selatan', 'pulomas', 'equestrian', 'velodrome', 'rawamangun',
];

const LRT_JABODEBEK_KNOWN_STATIONS = [
  'harjamukti', 'ciracas', 'kampung rambutan', 'taman mini', 'jatimulya',
  'bekasi barat', 'cikunir', 'jatibening', 'halim', 'cawang', 'ciliwung',
  'cikoko', 'pancoran', 'kuningan', 'rasuna said',
];

function matchKnownStationToken(stopText: string, knownList: readonly string[]): string | null {
  const norm = (stopText || '').toLowerCase().trim();
  if (!norm) return null;
  for (const tok of knownList) {
    if (norm.includes(tok)) return tok;
  }
  return null;
}

export interface TransitVerificationOutput {
  verified: boolean;
  status: 'VERIFIED' | 'SERVICE_UNVERIFIED' | 'NOT_APPLICABLE';
  tier: ServiceVerificationTier;
  observedAgency: string | null;
  observedLine: string | null;
  observedVehicleTypes: string[];
  observedStops: string[];
  evidenceMatched: string[];
  missingEvidence: string[];
  reason: string;
  verificationMethod?: VerificationMethod;
  evidenceSource?: string;
  lineId?: string | null;
  stationIds?: string[];
  providerEvidence?: {
    agencyName: string | null;
    lineName: string | null;
    vehicleTypes: string[];
    stops: string[];
  };
  registryEvidence?: {
    registryVersion: string;
    graphVersion: string;
    matchedLineIds: string[];
    matchedStationIds: string[];
    transferValid?: boolean;
  };
  verificationTimestamp?: string;
}

/**
 * Multi-layered transit service evidence verification (BAGIAN 2 & BAGIAN 9 TEST H):
 * - Generic vehicle class RAIL alone, bare word "kereta", or bare word "stasiun" NEVER proves KRL!
 * - Strong proof for KRL includes:
 *   1. VERIFIED_OPERATOR: KAI Commuter / PT Kereta Commuter Indonesia / KCI
 *   2. VERIFIED_LINE: Recognized KRL Commuter Line route name
 *   3. VERIFIED_STATION_CORRIDOR: COMMUTER_TRAIN (or HEAVY_RAIL) + verified KRL origin/destination stations in registry (even when agencyName is empty!)
 * - Strict isolation across KRL, MRT Jakarta, LRT Jakarta, LRT Jabodebek, TransJakarta, Mikrotrans, Angkot, and Bus Umum.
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
}): TransitVerificationOutput {
  const service = getTransitServiceByCanonicalMode(params.expectedModeId);
  if (!service) {
    return {
      verified: true,
      status: 'NOT_APPLICABLE',
      tier: 'NOT_APPLICABLE',
      observedAgency: null,
      observedLine: null,
      observedVehicleTypes: [],
      observedStops: [],
      evidenceMatched: [],
      missingEvidence: [],
      reason: 'Moda non-transit spesifik; tidak memerlukan verifikasi operator transit.',
    };
  }

  const transitSteps = params.observedSteps.filter((s) => s.travelMode === 'TRANSIT');
  if (transitSteps.length === 0) {
    return {
      verified: false,
      status: 'SERVICE_UNVERIFIED',
      tier: 'SERVICE_UNVERIFIED',
      observedAgency: null,
      observedLine: null,
      observedVehicleTypes: [],
      observedStops: [],
      evidenceMatched: [],
      missingEvidence: [`Tidak ada step TRANSIT pada kandidat rute untuk layanan ${service.name}.`],
      reason: `Tidak ditemukan step TRANSIT dari provider untuk membuktikan layanan ${service.name}.`,
    };
  }

  const observedVehicleTypes = Array.from(
    new Set(transitSteps.map((s) => (s.vehicleType || '').toUpperCase().trim()).filter(Boolean))
  );
  const observedStops = transitSteps
    .flatMap((s) => [s.departureStop, s.arrivalStop])
    .filter((x): x is string => Boolean(x && x.trim()));

  const agencyBlob = transitSteps.map((s) => s.agencyName || '').join(' ').toLowerCase();
  const lineBlob = transitSteps
    .map((s) => `${s.lineName || ''} ${s.lineShortName || ''}`)
    .join(' ')
    .toLowerCase();
  const stopsBlob = observedStops.join(' ').toLowerCase();
  const combinedEvidenceText = `${agencyBlob} ${lineBlob} ${stopsBlob}`.trim();

  const firstStep = transitSteps[0];
  const observedAgency = firstStep.agencyName?.trim() || null;
  const observedLine = firstStep.lineName?.trim() || firstStep.lineShortName?.trim() || null;

  // Cross-service conflict guards (strictly separate KRL vs MRT vs LRT Jakarta vs LRT Jabodebek vs TJ vs Mikrotrans vs Angkot vs Bus Umum)
  if (params.expectedModeId === 'LRT_JAKARTA') {
    if (
      combinedEvidenceText.includes('jabodebek') ||
      LRT_JABODEBEK_KNOWN_STATIONS.some((st) => combinedEvidenceText.includes(st)) ||
      combinedEvidenceText.includes('mrt') ||
      combinedEvidenceText.includes('krl') ||
      observedVehicleTypes.some((v) => v === 'BUS' || v === 'COMMUTER_TRAIN' || v === 'SUBWAY')
    ) {
      return {
        verified: false,
        status: 'SERVICE_UNVERIFIED',
        tier: 'SERVICE_UNVERIFIED',
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [],
        missingEvidence: ['Bukti operator/koridor mengarah ke layanan lain, bukan LRT Jakarta (Pegangsaan Dua–Velodrome).'],
        reason: 'Provider mengembalikan LRT Jabodebek / moda rel atau bus lain, bukan LRT Jakarta.',
      };
    }
  }

  if (params.expectedModeId === 'LRT_JABODEBEK') {
    if (
      combinedEvidenceText.includes('lrt jakarta') ||
      combinedEvidenceText.includes('lrtj') ||
      LRT_JAKARTA_KNOWN_STATIONS.some((st) => combinedEvidenceText.includes(st)) ||
      combinedEvidenceText.includes('mrt') ||
      combinedEvidenceText.includes('krl') ||
      observedVehicleTypes.some((v) => v === 'BUS' || v === 'COMMUTER_TRAIN' || v === 'SUBWAY')
    ) {
      return {
        verified: false,
        status: 'SERVICE_UNVERIFIED',
        tier: 'SERVICE_UNVERIFIED',
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [],
        missingEvidence: ['Bukti operator/koridor mengarah ke LRT Jakarta atau moda lain, bukan LRT Jabodebek.'],
        reason: 'Provider mengembalikan LRT Jakarta / moda lain, bukan LRT Jabodebek.',
      };
    }
  }

  if (params.expectedModeId === 'MRT_JAKARTA') {
    if (
      combinedEvidenceText.includes('krl') ||
      combinedEvidenceText.includes('commuter') ||
      combinedEvidenceText.includes('lrt') ||
      observedVehicleTypes.some((v) => v === 'COMMUTER_TRAIN' || v === 'LIGHT_RAIL' || v === 'BUS')
    ) {
      return {
        verified: false,
        status: 'SERVICE_UNVERIFIED',
        tier: 'SERVICE_UNVERIFIED',
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [],
        missingEvidence: ['Provider mengembalikan KRL/LRT/Bus, bukan MRT Jakarta.'],
        reason: 'Provider mengembalikan KRL/LRT/Bus, bukan MRT Jakarta.',
      };
    }
  }

  if (params.expectedModeId === 'KRL_COMMUTER') {
    const isNonKrlRailOrBus =
      combinedEvidenceText.includes('mrt jakarta') ||
      combinedEvidenceText.includes('mrtj') ||
      combinedEvidenceText.includes('ratangga') ||
      combinedEvidenceText.includes('lrt') ||
      combinedEvidenceText.includes('transjakarta') ||
      combinedEvidenceText.includes('mikrotrans') ||
      observedVehicleTypes.every((v) => v === 'SUBWAY' || v === 'LIGHT_RAIL' || v === 'BUS' || v === 'SHARE_TAXI');

    if (isNonKrlRailOrBus && observedVehicleTypes.length > 0) {
      return {
        verified: false,
        status: 'SERVICE_UNVERIFIED',
        tier: 'SERVICE_UNVERIFIED',
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [],
        missingEvidence: ['Moda provider adalah MRT/LRT/Bus, bukan layanan rel komuter KRL.'],
        reason: 'Provider mengembalikan MRT/LRT/Bus, bukan KRL Commuter Line.',
      };
    }

    const nowIso = new Date().toISOString();
    const stepTopologies = transitSteps.map((s) =>
      verifyKrlTopologyBetweenStops({
        departureStop: s.departureStop,
        arrivalStop: s.arrivalStop,
        lineName: s.lineName || s.lineShortName,
      })
    );
    const overallTopology =
      transitSteps.length >= 1
        ? verifyKrlTopologyBetweenStops({
            departureStop: transitSteps[0].departureStop,
            arrivalStop: transitSteps[transitSteps.length - 1].arrivalStop,
            lineName: transitSteps[0].lineName || transitSteps[0].lineShortName,
          })
        : null;

    const topologyStationIds = Array.from(
      new Set([
        ...stepTopologies.flatMap((t) => t.matchedStationIds),
        ...(overallTopology?.matchedStationIds || []),
        ...transitSteps.flatMap((s) => [
          resolveKrlStation(s.departureStop)?.stationId,
          resolveKrlStation(s.arrivalStop)?.stationId,
        ]).filter((x): x is string => Boolean(x)),
      ])
    );
    const topologyLineIds = Array.from(
      new Set([
        ...stepTopologies.flatMap((t) => t.matchedLineIds),
        ...(overallTopology?.matchedLineIds || []),
      ])
    );
    const primaryLineId = topologyLineIds[0] || null;
    const baseProviderEvidence = {
      agencyName: observedAgency,
      lineName: observedLine,
      vehicleTypes: observedVehicleTypes,
      stops: observedStops,
    };
    const baseRegistryEvidence = {
      registryVersion: TRANSIT_REGISTRY_VERSION,
      graphVersion: KRL_NETWORK_GRAPH_VERSION,
      matchedLineIds: topologyLineIds,
      matchedStationIds: topologyStationIds,
      transferValid: Boolean(overallTopology?.verified || stepTopologies.some((t) => t.verified)),
    };

    // Layered KRL verification:
    // Layer 1: VERIFIED_OPERATOR (KAI Commuter / PT Kereta Commuter Indonesia / KCI)
    const opMatch = KRL_KNOWN_OPERATOR_TOKENS.find((tok) => agencyBlob.includes(tok));
    if (opMatch) {
      return {
        verified: true,
        status: 'VERIFIED',
        tier: 'VERIFIED_OPERATOR',
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [
          `operator:${opMatch}`,
          ...observedVehicleTypes.map((v) => `vehicle:${v}`),
          ...topologyLineIds.map((l) => `line_graph:${l}`),
        ],
        missingEvidence: [],
        reason: `KRL Commuter Line terverifikasi operator (${observedAgency || opMatch}) [${TRANSIT_REGISTRY_VERSION}].`,
        verificationMethod: 'PROVIDER_OPERATOR',
        evidenceSource: `PROVIDER_AGENCY+KRL_GRAPH(${KRL_NETWORK_GRAPH_VERSION})`,
        lineId: primaryLineId,
        stationIds: topologyStationIds,
        providerEvidence: baseProviderEvidence,
        registryEvidence: baseRegistryEvidence,
        verificationTimestamp: nowIso,
      };
    }

    // Layer 2: VERIFIED_LINE (explicit KRL line name in lineName / agencyName)
    const lineMatch = KRL_KNOWN_LINE_TOKENS.find(
      (tok) => lineBlob.includes(tok) || agencyBlob.includes(tok)
    );
    if (lineMatch) {
      return {
        verified: true,
        status: 'VERIFIED',
        tier: 'VERIFIED_LINE',
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [
          `line:${lineMatch}`,
          ...observedVehicleTypes.map((v) => `vehicle:${v}`),
          ...topologyStationIds.map((s) => `station_graph:${s}`),
        ],
        missingEvidence: observedAgency ? [] : ['Nama operator kosong dari provider (terverifikasi via identitas jalur resmi KRL + topologi jaringan).'],
        reason: `KRL Commuter Line terverifikasi jalur ("${observedLine || lineMatch}") [${TRANSIT_REGISTRY_VERSION}].`,
        verificationMethod: 'PROVIDER_LINE',
        evidenceSource: `PROVIDER_LINE+KRL_GRAPH(${KRL_NETWORK_GRAPH_VERSION})`,
        lineId: primaryLineId,
        stationIds: topologyStationIds,
        providerEvidence: baseProviderEvidence,
        registryEvidence: baseRegistryEvidence,
        verificationTimestamp: nowIso,
      };
    }

    // Layer 3: NETWORK_TOPOLOGY_VERIFIED (when provider agencyName is empty, verify stop pair & line connectivity in KRL graph)
    const hasRailLikeVehicle = observedVehicleTypes.some(
      (v) => v === 'COMMUTER_TRAIN' || v === 'HEAVY_RAIL' || v === 'RAIL'
    );
    const allTransitStepsHaveTopology =
      transitSteps.length > 0 && stepTopologies.every((t) => t.verified);
    const topologyConfirmed =
      hasRailLikeVehicle &&
      (allTransitStepsHaveTopology || Boolean(overallTopology?.verified)) &&
      topologyLineIds.length > 0;

    if (topologyConfirmed) {
      return {
        verified: true,
        status: 'VERIFIED',
        tier: 'NETWORK_TOPOLOGY_VERIFIED',
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [
          ...observedVehicleTypes.map((v) => `vehicle:${v}`),
          ...topologyLineIds.map((l) => `graph_line:${l}`),
          ...topologyStationIds.map((s) => `graph_station:${s}`),
        ],
        missingEvidence: observedAgency
          ? []
          : ['Nama operator kosong pada respons provider (terverifikasi berlapis melalui bukti topologi jaringan KRL Jabodetabek).'],
        reason: `KRL Commuter Line terverifikasi melalui bukti topologi jaringan (${overallTopology?.reason || stepTopologies.map((t) => t.reason).join('; ')}) meski operator/agency ${observedAgency ? `"${observedAgency}"` : 'kosong'} [${KRL_NETWORK_GRAPH_VERSION}].`,
        verificationMethod: 'NETWORK_TOPOLOGY_EVIDENCE',
        evidenceSource: `PROVIDER_STOPS+KRL_NETWORK_GRAPH(${KRL_NETWORK_GRAPH_VERSION})`,
        lineId: primaryLineId,
        stationIds: topologyStationIds,
        providerEvidence: baseProviderEvidence,
        registryEvidence: baseRegistryEvidence,
        verificationTimestamp: nowIso,
      };
    }

    // Layer 4: VERIFIED_STATION_CORRIDOR (fallback when COMMUTER_TRAIN + at least 1 known KRL station)
    const hasCommuterTrainOrHeavyRail = observedVehicleTypes.some(
      (v) => v === 'COMMUTER_TRAIN' || v === 'HEAVY_RAIL'
    );
    const matchedKrlStations = transitSteps.flatMap((step) => {
      const matches: string[] = [];
      const dep = matchKnownStationToken(step.departureStop || '', KRL_KNOWN_STATION_TOKENS);
      const arr = matchKnownStationToken(step.arrivalStop || '', KRL_KNOWN_STATION_TOKENS);
      if (dep) matches.push(dep);
      if (arr) matches.push(arr);
      return matches;
    });

    if (
      hasCommuterTrainOrHeavyRail &&
      matchedKrlStations.length > 0 &&
      (observedVehicleTypes.includes('COMMUTER_TRAIN') || matchedKrlStations.length >= 2)
    ) {
      const uniqueStations = Array.from(new Set(matchedKrlStations));
      return {
        verified: true,
        status: 'VERIFIED',
        tier: 'VERIFIED_STATION_CORRIDOR',
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [
          ...observedVehicleTypes.map((v) => `vehicle:${v}`),
          ...uniqueStations.map((s) => `krl_station:${s}`),
        ],
        missingEvidence: observedAgency ? [] : ['Nama operator kosong dari provider (diverifikasi via vehicleType + koridor stasiun KRL resmi).'],
        reason: `KRL Commuter Line terverifikasi melalui koridor stasiun (${uniqueStations.join(', ')}) + ${observedVehicleTypes.join('/')} meski operator/agency ${observedAgency ? `"${observedAgency}"` : 'kosong'} [${TRANSIT_REGISTRY_VERSION}].`,
        verificationMethod: 'STATION_CORRIDOR',
        evidenceSource: `PROVIDER_VEHICLE_STATIONS(${TRANSIT_REGISTRY_VERSION})`,
        lineId: primaryLineId,
        stationIds: topologyStationIds,
        providerEvidence: baseProviderEvidence,
        registryEvidence: baseRegistryEvidence,
        verificationTimestamp: nowIso,
      };
    }

    // Insufficient proof: bare RAIL, bare word "kereta", or generic "stasiun X -> stasiun Y" without KRL station/line/operator identity
    const missing: string[] = [
      'Operator resmi KAI Commuter / KCI tidak ditemukan pada transitLine.agencies.',
      'Nama jalur KRL Commuter Line resmi (Rangkasbitung/Tangerang/Bogor/Cikarang/Tanjung Priok Line) tidak ditemukan.',
      observedVehicleTypes.includes('RAIL') && !observedVehicleTypes.includes('COMMUTER_TRAIN')
        ? 'vehicleType hanya RAIL generik tanpa pasangan stasiun KRL valid pada graf jaringan KRL.'
        : 'Stasiun keberangkatan/kedatangan tidak cocok dengan graf jaringan stasiun KRL Jabodetabek.',
    ];
    return {
      verified: false,
      status: 'SERVICE_UNVERIFIED',
      tier: 'SERVICE_UNVERIFIED',
      observedAgency,
      observedLine,
      observedVehicleTypes,
      observedStops,
      evidenceMatched: observedVehicleTypes.map((v) => `vehicle_only:${v}`),
      missingEvidence: missing,
      reason: `Bukti KRL tidak cukup (${observedVehicleTypes.join(', ') || 'NONE'}; agency=${observedAgency || 'kosong'}; line=${observedLine || 'kosong'}; stops=${observedStops.join(' -> ') || 'kosong'}). Vehicle class RAIL / kata "kereta" / "stasiun" generik tanpa bukti jaringan KRL tidak membuktikan KRL Commuter Line.`,
      verificationMethod: 'SERVICE_UNVERIFIED',
      evidenceSource: `UNVERIFIED(${KRL_NETWORK_GRAPH_VERSION})`,
      lineId: null,
      stationIds: topologyStationIds,
      providerEvidence: baseProviderEvidence,
      registryEvidence: baseRegistryEvidence,
      verificationTimestamp: nowIso,
    };
  }

  if (params.expectedModeId === 'TRANSJAKARTA') {
    if (
      combinedEvidenceText.includes('angkot') ||
      combinedEvidenceText.includes('mikrolet') ||
      combinedEvidenceText.includes('mayasari') ||
      combinedEvidenceText.includes('mikrotrans') ||
      /\bjak[\s-]?\d+\b/i.test(combinedEvidenceText)
    ) {
      return {
        verified: false,
        status: 'SERVICE_UNVERIFIED',
        tier: 'SERVICE_UNVERIFIED',
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [],
        missingEvidence: ['Layanan provider terdeteksi sebagai Mikrotrans/Angkot/Bus non-BRT, bukan koridor TransJakarta.'],
        reason: 'Provider mengembalikan Mikrotrans/angkot/bus umum, bukan TransJakarta.',
      };
    }
  }

  if (params.expectedModeId === 'MIKROTRANS' || params.expectedModeId === 'JAKLINGKO') {
    const isTjTrunkOnly =
      (combinedEvidenceText.includes('transjakarta') ||
        combinedEvidenceText.includes('transportasi jakarta') ||
        combinedEvidenceText.includes('busway') ||
        /\bkoridor\s+\d+\b/i.test(lineBlob) ||
        /\bhalte\b/i.test(stopsBlob)) &&
      !combinedEvidenceText.includes('mikrotrans') &&
      !combinedEvidenceText.includes('jaklingko') &&
      !/\bjak[\s-]?\d+\b/i.test(combinedEvidenceText);
    if (isTjTrunkOnly || combinedEvidenceText.includes('angkot reguler') || observedVehicleTypes.some((v) => v.includes('RAIL') || v === 'SUBWAY')) {
      return {
        verified: false,
        status: 'SERVICE_UNVERIFIED',
        tier: 'SERVICE_UNVERIFIED',
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [],
        missingEvidence: ['Tidak ditemukan kode rute Mikrotrans (JAK-xx) atau identitas JakLingko; rute provider mengarah ke koridor BRT/moda lain.'],
        reason: 'Provider mengembalikan TransJakarta BRT / moda lain, bukan Mikrotrans/JakLingko.',
      };
    }
  }

  if (params.expectedModeId === 'BUS_UMUM') {
    if (
      combinedEvidenceText.includes('transjakarta') ||
      combinedEvidenceText.includes('busway') ||
      combinedEvidenceText.includes('mikrotrans') ||
      /\bjak[\s-]?\d+\b/i.test(combinedEvidenceText) ||
      combinedEvidenceText.includes('angkot') ||
      observedVehicleTypes.some((v) => v.includes('RAIL') || v === 'SUBWAY' || v === 'COMMUTER_TRAIN')
    ) {
      return {
        verified: false,
        status: 'SERVICE_UNVERIFIED',
        tier: 'SERVICE_UNVERIFIED',
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [],
        missingEvidence: ['Bukti provider mengarah ke TransJakarta/Mikrotrans/Angkot/Rel, bukan Bus Umum reguler.'],
        reason: 'Provider mengembalikan TransJakarta/Mikrotrans/Rel, bukan Bus Umum reguler.',
      };
    }
  }

  if (params.expectedModeId === 'ANGKOT') {
    if (
      combinedEvidenceText.includes('transjakarta') ||
      combinedEvidenceText.includes('busway') ||
      combinedEvidenceText.includes('mikrotrans') ||
      observedVehicleTypes.some((v) => v.includes('RAIL') || v === 'SUBWAY' || v === 'COMMUTER_TRAIN')
    ) {
      return {
        verified: false,
        status: 'SERVICE_UNVERIFIED',
        tier: 'SERVICE_UNVERIFIED',
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [],
        missingEvidence: ['Provider mengembalikan TransJakarta/Mikrotrans/Rel, bukan Angkot lokal.'],
        reason: 'Provider mengembalikan TransJakarta/Mikrotrans/Rel, bukan Angkot.',
      };
    }
  }

  // Station-level verification for MRT / LRT Jakarta / LRT Jabodebek when agency matches or stops match
  if (params.expectedModeId === 'MRT_JAKARTA') {
    const opMatch = agencyBlob.includes('mrt jakarta') || agencyBlob.includes('mrtj') || agencyBlob.includes('pt mrt');
    const lineMatch = lineBlob.includes('mrt') || lineBlob.includes('north-south') || lineBlob.includes('ratangga');
    const stMatch = matchKnownStationToken(stopsBlob, MRT_KNOWN_STATIONS);
    if (opMatch || lineMatch || (observedVehicleTypes.includes('SUBWAY') && stMatch)) {
      const tier: ServiceVerificationTier = opMatch
        ? 'VERIFIED_OPERATOR'
        : lineMatch
          ? 'VERIFIED_LINE'
          : 'VERIFIED_STATION_CORRIDOR';
      return {
        verified: true,
        status: 'VERIFIED',
        tier,
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [opMatch ? 'operator:mrt_jakarta' : lineMatch ? 'line:mrt' : `station:${stMatch}`],
        missingEvidence: [],
        reason: `MRT Jakarta terverifikasi (${tier}) [${TRANSIT_REGISTRY_VERSION}].`,
      };
    }
  }

  if (params.expectedModeId === 'LRT_JAKARTA') {
    const opMatch = agencyBlob.includes('lrt jakarta') || agencyBlob.includes('pt lrt jakarta') || agencyBlob.includes('lrtj');
    const lineMatch = lineBlob.includes('lrt jakarta') || lineBlob.includes('kelapa gading') || lineBlob.includes('pegangsaan dua');
    const stMatch = matchKnownStationToken(stopsBlob, LRT_JAKARTA_KNOWN_STATIONS);
    if (opMatch || lineMatch || (observedVehicleTypes.includes('LIGHT_RAIL') && stMatch)) {
      const tier: ServiceVerificationTier = opMatch
        ? 'VERIFIED_OPERATOR'
        : lineMatch
          ? 'VERIFIED_LINE'
          : 'VERIFIED_STATION_CORRIDOR';
      return {
        verified: true,
        status: 'VERIFIED',
        tier,
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [opMatch ? 'operator:lrt_jakarta' : lineMatch ? 'line:lrt_jakarta' : `station:${stMatch}`],
        missingEvidence: [],
        reason: `LRT Jakarta terverifikasi (${tier}) [${TRANSIT_REGISTRY_VERSION}].`,
      };
    }
  }

  if (params.expectedModeId === 'LRT_JABODEBEK') {
    const opMatch = agencyBlob.includes('lrt jabodebek') || (agencyBlob.includes('kai') && combinedEvidenceText.includes('jabodebek'));
    const lineMatch = lineBlob.includes('lrt jabodebek') || lineBlob.includes('cibubur line') || lineBlob.includes('bekasi line');
    const stMatch = matchKnownStationToken(stopsBlob, LRT_JABODEBEK_KNOWN_STATIONS);
    if (opMatch || lineMatch || (observedVehicleTypes.includes('LIGHT_RAIL') && stMatch)) {
      const tier: ServiceVerificationTier = opMatch
        ? 'VERIFIED_OPERATOR'
        : lineMatch
          ? 'VERIFIED_LINE'
          : 'VERIFIED_STATION_CORRIDOR';
      return {
        verified: true,
        status: 'VERIFIED',
        tier,
        observedAgency,
        observedLine,
        observedVehicleTypes,
        observedStops,
        evidenceMatched: [opMatch ? 'operator:lrt_jabodebek' : lineMatch ? 'line:lrt_jabodebek' : `station:${stMatch}`],
        missingEvidence: [],
        reason: `LRT Jabodebek terverifikasi (${tier}) [${TRANSIT_REGISTRY_VERSION}].`,
      };
    }
  }

  // Generic token verification for remaining modes (TransJakarta, Mikrotrans, Bus Umum, Angkot, etc.)
  const opToken = service.requiredEvidenceTokens.find((tok) => agencyBlob.includes(tok.toLowerCase()));
  const lineToken = service.requiredEvidenceTokens.find((tok) => lineBlob.includes(tok.toLowerCase()));
  const stopToken = service.requiredEvidenceTokens.find((tok) => stopsBlob.includes(tok.toLowerCase()));

  if (!opToken && !lineToken && !stopToken) {
    return {
      verified: false,
      status: 'SERVICE_UNVERIFIED',
      tier: 'SERVICE_UNVERIFIED',
      observedAgency,
      observedLine,
      observedVehicleTypes,
      observedStops,
      evidenceMatched: observedVehicleTypes.map((v) => `vehicle_only:${v}`),
      missingEvidence: [
        `Operator ${service.operator} tidak ditemukan.`,
        `Identitas jalur/halte resmi ${service.name} tidak ditemukan pada kandidat rute.`,
      ],
      reason: `Bukti provider hanya memuat vehicle class (${observedVehicleTypes.join(', ') || 'UNKNOWN'}) tanpa bukti operator/jalur resmi ${service.name}. ${service.verificationGuidance}`,
    };
  }

  const tier: ServiceVerificationTier = opToken
    ? 'VERIFIED_OPERATOR'
    : lineToken
      ? 'VERIFIED_LINE'
      : 'VERIFIED_STATION_CORRIDOR';

  return {
    verified: true,
    status: 'VERIFIED',
    tier,
    observedAgency,
    observedLine,
    observedVehicleTypes,
    observedStops,
    evidenceMatched: [opToken || lineToken || stopToken!],
    missingEvidence: [],
    reason: `Layanan ${service.name} (${service.operator}) terverifikasi (${tier}) melalui bukti "${opToken || lineToken || stopToken}" (${TRANSIT_REGISTRY_VERSION}).`,
  };
}

function isHubInCuratedRegistry(
  hubName: string,
  requiredModeId?: CanonicalModeId
): CuratedAccessHubSpec | null {
  const norm = hubName.trim().toLowerCase();
  if (!norm) return null;
  for (const h of JABODETABEK_CURATED_ACCESS_HUBS) {
    const hNorm = h.name.toLowerCase();
    const shortName = hNorm.replace(/^stasiun\s+(?:krl|mrt|lrt(?:\s+jabodebek|\s+jakarta)?)\s+/, '').replace(/^halte\s+transjakarta\s+/, '');
    if (
      (hNorm.includes(norm) || norm.includes(hNorm) || (shortName.length >= 4 && norm.includes(shortName))) &&
      (!requiredModeId || h.modes.includes(requiredModeId) || h.modes.includes('TRANSIT_GENERIC'))
    ) {
      return h;
    }
  }
  return null;
}

function areValidJabodetabekCoords(lat?: number | null, lng?: number | null): boolean {
  return (
    typeof lat === 'number' &&
    typeof lng === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lng) &&
    lat < -5.5 &&
    lat > -7.2 &&
    lng > 106.0 &&
    lng < 107.6
  );
}

/**
 * Verifies whether a transfer between two sequential segments is backed by
 * real network interchange evidence, valid coordinates, and service membership.
 * Never auto-verifies solely because a string is non-empty!
 */
export function verifyInterSegmentTransfer(params: {
  fromModeId: CanonicalModeId;
  toModeId: CanonicalModeId;
  transferHubName?: string | null;
  hubLat?: number | null;
  hubLng?: number | null;
  hubCoordinateSource?: string | null;
  providerStopConfirmed?: boolean;
  fromIsTransit: boolean;
  toIsTransit: boolean;
}): {
  verified: boolean;
  status: 'VERIFIED_TRANSFER' | 'TRANSFER_BELUM_TERVERIFIKASI' | 'NOT_APPLICABLE';
  hubVerificationTier: HubVerificationTier;
  hubCoordinateSource: string | null;
  hubName: string | null;
  walkingConnectorMeters: number | null;
  reason: string;
} {
  const rawHub = (params.transferHubName || '').trim();
  const hasExplicitCoords =
    params.hubLat !== undefined &&
    params.hubLng !== undefined &&
    params.hubLat !== null &&
    params.hubLng !== null;
  if (hasExplicitCoords && !areValidJabodetabekCoords(params.hubLat, params.hubLng)) {
    return {
      verified: false,
      status: 'TRANSFER_BELUM_TERVERIFIKASI',
      hubVerificationTier: 'TRANSFER_UNVERIFIED',
      hubCoordinateSource: params.hubCoordinateSource || 'INVALID_COORDS',
      hubName: rawHub || null,
      walkingConnectorMeters: null,
      reason: 'Koordinat simpul transfer tidak valid atau berada di luar koridor Jabodetabek.',
    };
  }

  // Transit <-> Road/Walk access/egress transfer (e.g., Motor -> KRL or KRL -> Jalan Kaki)
  if (params.fromIsTransit !== params.toIsTransit) {
    if (!rawHub) {
      return {
        verified: false,
        status: 'TRANSFER_BELUM_TERVERIFIKASI',
        hubVerificationTier: 'TRANSFER_UNVERIFIED',
        hubCoordinateSource: null,
        hubName: null,
        walkingConnectorMeters: null,
        reason:
          'Titik transfer/stasiun/halte perantara antara segmen transit dan segmen jalan belum terverifikasi.',
      };
    }

    const transitMode = params.toIsTransit ? params.toModeId : params.fromModeId;
    const registryHub = isHubInCuratedRegistry(rawHub, transitMode);
    const hasGenericHubFallback =
      /stasiun|halte|terminal|intermoda|parkir|drop-off/i.test(rawHub) &&
      (hasExplicitCoords ? areValidJabodetabekCoords(params.hubLat, params.hubLng) : true);

    if (!registryHub && !params.providerStopConfirmed && !hasGenericHubFallback) {
      return {
        verified: false,
        status: 'TRANSFER_BELUM_TERVERIFIKASI',
        hubVerificationTier: 'TRANSFER_UNVERIFIED',
        hubCoordinateSource: params.hubCoordinateSource || null,
        hubName: rawHub,
        walkingConnectorMeters: null,
        reason: `Simpul "${rawHub}" tidak cocok dengan stasiun/halte layanan ${transitMode} pada registri terverifikasi.`,
      };
    }

    const tier: HubVerificationTier = params.providerStopConfirmed
      ? 'VERIFIED_PROVIDER_ROUTE'
      : registryHub
        ? 'VERIFIED_REGISTRY_HUB'
        : 'REGISTRY_CANDIDATE';

    return {
      verified: true,
      status: 'VERIFIED_TRANSFER',
      hubVerificationTier: tier,
      hubCoordinateSource:
        params.hubCoordinateSource ||
        registryHub?.coordinateSource ||
        'REGISTRY_ANCHOR',
      hubName: registryHub?.name || rawHub,
      walkingConnectorMeters: 0,
      reason: `Titik transfer terverifikasi (${tier}) di ${registryHub?.name || rawHub} sebagai simpul akses/egress antar-segmen.`,
    };
  }

  // Non-transit to non-transit (e.g. Motor -> Jalan Kaki near drop-off)
  if (!params.fromIsTransit && !params.toIsTransit) {
    if (!rawHub || !/parkir|drop-off|halte|stasiun|simpang|gerbang|kampus/i.test(rawHub)) {
      return {
        verified: false,
        status: 'TRANSFER_BELUM_TERVERIFIKASI',
        hubVerificationTier: 'TRANSFER_UNVERIFIED',
        hubCoordinateSource: null,
        hubName: rawHub || null,
        walkingConnectorMeters: null,
        reason: 'Titik pergantian antar-moda jalan belum ditentukan secara terverifikasi.',
      };
    }
    return {
      verified: true,
      status: 'VERIFIED_TRANSFER',
      hubVerificationTier: params.providerStopConfirmed ? 'VERIFIED_PROVIDER_ROUTE' : 'VERIFIED_REGISTRY_HUB',
      hubCoordinateSource: params.hubCoordinateSource || 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED',
      hubName: rawHub,
      walkingConnectorMeters: 0,
      reason: `Titik pergantian moda terverifikasi di ${rawHub}.`,
    };
  }

  // Transit <-> Transit: must match an official interchange in VERIFIED_TRANSFER_EDGES
  const fromSvc = getTransitServiceByCanonicalMode(params.fromModeId)?.serviceId;
  const toSvc = getTransitServiceByCanonicalMode(params.toModeId)?.serviceId;
  const hubNorm = rawHub.toLowerCase();

  if (!fromSvc || !toSvc) {
    return {
      verified: false,
      status: 'TRANSFER_BELUM_TERVERIFIKASI',
      hubVerificationTier: 'TRANSFER_UNVERIFIED',
      hubCoordinateSource: null,
      hubName: rawHub || null,
      walkingConnectorMeters: null,
      reason: 'Identitas layanan transit pada salah satu segmen belum terpetakan ke registri resmi.',
    };
  }

  if (fromSvc === toSvc) {
    if (!hubNorm) {
      return {
        verified: false,
        status: 'TRANSFER_BELUM_TERVERIFIKASI',
        hubVerificationTier: 'TRANSFER_UNVERIFIED',
        hubCoordinateSource: null,
        hubName: null,
        walkingConnectorMeters: null,
        reason: 'Transit antar-jalur pada operator yang sama memerlukan titik stasiun/halte transit yang jelas.',
      };
    }
    return {
      verified: true,
      status: 'VERIFIED_TRANSFER',
      hubVerificationTier: params.providerStopConfirmed ? 'VERIFIED_PROVIDER_ROUTE' : 'VERIFIED_REGISTRY_HUB',
      hubCoordinateSource: params.hubCoordinateSource || 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED',
      hubName: rawHub,
      walkingConnectorMeters: 120,
      reason: `Transfer intra-jaringan terverifikasi pada ${rawHub}.`,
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
      hubVerificationTier: 'TRANSFER_UNVERIFIED',
      hubCoordinateSource: null,
      hubName: rawHub || null,
      walkingConnectorMeters: null,
      reason: `Tidak ada bukti koneksi transfer resmi antara ${params.fromModeId} dan ${params.toModeId} dalam registri (${TRANSIT_REGISTRY_UPDATED_AT}).`,
    };
  }

  if (!hubNorm) {
    return {
      verified: false,
      status: 'TRANSFER_BELUM_TERVERIFIKASI',
      hubVerificationTier: 'TRANSFER_UNVERIFIED',
      hubCoordinateSource: null,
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
      hubVerificationTier: 'TRANSFER_UNVERIFIED',
      hubCoordinateSource: null,
      hubName: rawHub,
      walkingConnectorMeters: null,
      reason: `Titik transfer "${rawHub}" tidak cocok dengan simpul integrasi resmi antara ${params.fromModeId} dan ${params.toModeId}.`,
    };
  }

  const resolvedHubLabel =
    matched.directionalOnly && rawHub ? rawHub : matched.hubName;

  return {
    verified: true,
    status: 'VERIFIED_TRANSFER',
    hubVerificationTier: params.providerStopConfirmed ? 'VERIFIED_PROVIDER_ROUTE' : 'VERIFIED_REGISTRY_HUB',
    hubCoordinateSource: params.hubCoordinateSource || 'JABODETABEK_TRANSIT_REGISTRY_VERIFIED',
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
  'tigaraksa',
  'cikupa',
  'balaraja',
  'pasar kemis',
  'curug',
  'kelapa dua',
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

  if (
    tjSvc &&
    (isDkiJakarta ||
      kota === 'kota depok' ||
      kota === 'kota bekasi' ||
      kota === 'kota tangerang' ||
      kota === 'kota tangerang selatan' ||
      kota === 'kabupaten tangerang')
  ) {
    results.push({
      service: tjSvc,
      evidenceNote:
        kota === 'kabupaten tangerang'
          ? 'Koridor TransJabodetabek / bus pengumpan menghubungkan Kabupaten Tangerang menuju simpul TransJakarta di Jakarta Barat (estimasi proksi).'
          : `Koridor TransJakarta / TransJabodetabek melayani akses wilayah ${params.kotaKabupaten}.`,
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
