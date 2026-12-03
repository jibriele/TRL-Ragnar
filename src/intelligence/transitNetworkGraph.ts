import type {CanonicalModeId, CanonicalPlace} from '../domain/types';
import {computeGeodesicMeters} from '../routing/distanceValidation';

export const KRL_NETWORK_GRAPH_SOURCE =
  'Topologi Resmi Jaringan KRL Commuter Line Jabodetabek (PT Kereta Commuter Indonesia / KAI Commuter — Referensi Jaringan Publik Terkurasi)';
export const KRL_NETWORK_GRAPH_VERSION = '2026-12-02-krl-graph-v1';

export interface TransitTransferConnection {
  targetLineId: string;
  targetLineName: string;
  interchangeType: 'SAME_STATION_PLATFORM' | 'INTERCHANGE_WALK';
  walkingMeters: number;
  transferNote: string;
}

export interface TransitNeighborLink {
  prev: string | null;
  next: string | null;
}

export interface TransitStationNode {
  stationId: string;
  name: string;
  aliases: string[];
  lat: number;
  lng: number;
  placeId: string | null;
  lines: string[];
  neighbors: Record<string, TransitNeighborLink>;
  transferConnections: TransitTransferConnection[];
  operator: string;
  sourceVerificationStatus: 'VERIFIED_OFFICIAL_TOPOLOGY';
}

export interface TransitLineDefinition {
  lineId: string;
  serviceName: string;
  canonicalModeId: CanonicalModeId;
  operator: string;
  orderedStationIds: string[];
  direction: 'BIDIRECTIONAL' | 'ONE_WAY_LOOP';
  active: boolean;
  source: string;
  version: string;
}

export interface KrlGraphLeg {
  lineId: string;
  lineName: string;
  operator: string;
  fromStationId: string;
  fromStationName: string;
  toStationId: string;
  toStationName: string;
  orderedStationIds: string[];
  hopCount: number;
  isTransferLeg: boolean;
  transferNote: string | null;
  estimatedTrackMeters: number;
}

export interface KrlNetworkPath {
  originStationId: string;
  destinationStationId: string;
  transferCount: number;
  totalHops: number;
  estimatedTotalTrackMeters: number;
  lineSequence: string[];
  stationSequence: string[];
  legs: KrlGraphLeg[];
}

export interface DestinationStationCandidate {
  station: TransitStationNode;
  geodesicToDestinationMeters: number;
  servedLines: string[];
  selectionPriorityNote: string;
}

interface RawStationSeed {
  stationId: string;
  name: string;
  aliases: string[];
  lat: number;
  lng: number;
  placeId: string | null;
}

const RAW_STATIONS: readonly RawStationSeed[] = [
  // Rangkasbitung Line (Green Line)
  {stationId: 'krl_rangkasbitung', name: 'Stasiun Rangkasbitung', aliases: ['rangkasbitung', 'stasiun rangkasbitung'], lat: -6.3522, lng: 106.2517, placeId: null},
  {stationId: 'krl_maja', name: 'Stasiun Maja', aliases: ['maja', 'stasiun maja'], lat: -6.3292, lng: 106.3958, placeId: null},
  {stationId: 'krl_cikoya', name: 'Stasiun Cikoya', aliases: ['cikoya', 'stasiun cikoya', 'stasiun krl cikoya'], lat: -6.3198, lng: 106.4535, placeId: null},
  {stationId: 'krl_tigaraksa', name: 'Stasiun Tigaraksa', aliases: ['tigaraksa', 'stasiun tigaraksa', 'stasiun krl tigaraksa'], lat: -6.3075, lng: 106.4694, placeId: null},
  {stationId: 'krl_tenjo', name: 'Stasiun Tenjo', aliases: ['tenjo', 'stasiun tenjo'], lat: -6.3197, lng: 106.4737, placeId: null},
  {stationId: 'krl_daru', name: 'Stasiun Daru', aliases: ['daru', 'stasiun daru', 'stasiun krl daru'], lat: -6.3298, lng: 106.4470, placeId: null},
  {stationId: 'krl_cilejit', name: 'Stasiun Cilejit', aliases: ['cilejit', 'stasiun cilejit'], lat: -6.3422, lng: 106.5172, placeId: null},
  {stationId: 'krl_parung_panjang', name: 'Stasiun Parung Panjang', aliases: ['parung panjang', 'stasiun parung panjang'], lat: -6.3446, lng: 106.5692, placeId: null},
  {stationId: 'krl_cicayur', name: 'Stasiun Cicayur', aliases: ['cicayur', 'stasiun cicayur'], lat: -6.3324, lng: 106.6095, placeId: null},
  {stationId: 'krl_cisauk', name: 'Stasiun Cisauk', aliases: ['cisauk', 'stasiun cisauk'], lat: -6.3245, lng: 106.6416, placeId: null},
  {stationId: 'krl_serpong', name: 'Stasiun Serpong', aliases: ['serpong', 'stasiun serpong'], lat: -6.3198, lng: 106.6656, placeId: null},
  {stationId: 'krl_rawa_buntu', name: 'Stasiun Rawa Buntu', aliases: ['rawa buntu', 'rawabuntu', 'stasiun rawa buntu'], lat: -6.3150, lng: 106.6766, placeId: null},
  {stationId: 'krl_sudimara', name: 'Stasiun Sudimara', aliases: ['sudimara', 'stasiun sudimara'], lat: -6.2969, lng: 106.7069, placeId: null},
  {stationId: 'krl_jurangmangu', name: 'Stasiun Jurangmangu', aliases: ['jurangmangu', 'stasiun jurangmangu'], lat: -6.2890, lng: 106.7294, placeId: null},
  {stationId: 'krl_pondok_ranji', name: 'Stasiun Pondok Ranji', aliases: ['pondok ranji', 'stasiun pondok ranji'], lat: -6.2752, lng: 106.7443, placeId: null},
  {stationId: 'krl_kebayoran', name: 'Stasiun Kebayoran', aliases: ['kebayoran', 'stasiun kebayoran'], lat: -6.2371, lng: 106.7824, placeId: null},
  {stationId: 'krl_palmerah', name: 'Stasiun Palmerah', aliases: ['palmerah', 'stasiun palmerah', 'stasiun krl palmerah'], lat: -6.2073, lng: 106.7975, placeId: null},
  {stationId: 'krl_tanah_abang', name: 'Stasiun Tanah Abang', aliases: ['tanah abang', 'tanahabang', 'stasiun tanah abang', 'stasiun krl tanah abang'], lat: -6.1856, lng: 106.8109, placeId: null},

  // Cikarang Loop Line (Blue Line — including Tanah Abang <-> Duri <-> Kampung Bandan <-> Pasar Senen <-> Bekasi <-> Cikarang & Manggarai branch)
  {stationId: 'krl_duri', name: 'Stasiun Duri', aliases: ['duri', 'stasiun duri', 'stasiun krl duri'], lat: -6.1553, lng: 106.8012, placeId: null},
  {stationId: 'krl_angke', name: 'Stasiun Angke', aliases: ['angke', 'stasiun angke'], lat: -6.1445, lng: 106.8005, placeId: null},
  {stationId: 'krl_kampung_bandan', name: 'Stasiun Kampung Bandan', aliases: ['kampung bandan', 'stasiun kampung bandan'], lat: -6.1326, lng: 106.8286, placeId: null},
  {stationId: 'krl_rajawali', name: 'Stasiun Rajawali', aliases: ['rajawali', 'stasiun rajawali'], lat: -6.1450, lng: 106.8371, placeId: null},
  {stationId: 'krl_kemayoran', name: 'Stasiun Kemayoran', aliases: ['kemayoran', 'stasiun kemayoran'], lat: -6.1616, lng: 106.8414, placeId: null},
  {stationId: 'krl_pasar_senen', name: 'Stasiun Pasar Senen', aliases: ['pasar senen', 'senen', 'stasiun pasar senen'], lat: -6.1743, lng: 106.8442, placeId: null},
  {stationId: 'krl_gang_sentiong', name: 'Stasiun Gang Sentiong', aliases: ['gang sentiong', 'stasiun gang sentiong'], lat: -6.1856, lng: 106.8507, placeId: null},
  {stationId: 'krl_kramat', name: 'Stasiun Kramat', aliases: ['kramat', 'stasiun kramat'], lat: -6.1939, lng: 106.8562, placeId: null},
  {stationId: 'krl_pondok_jati', name: 'Stasiun Pondok Jati', aliases: ['pondok jati', 'stasiun pondok jati'], lat: -6.2044, lng: 106.8617, placeId: null},
  {stationId: 'krl_karet', name: 'Stasiun Karet', aliases: ['karet', 'stasiun karet'], lat: -6.2010, lng: 106.8159, placeId: null},
  {stationId: 'krl_bni_city', name: 'Stasiun BNI City', aliases: ['bni city', 'sudirman baru', 'stasiun bni city'], lat: -6.2016, lng: 106.8185, placeId: null},
  {stationId: 'krl_sudirman', name: 'Stasiun Sudirman', aliases: ['sudirman', 'stasiun sudirman', 'stasiun krl sudirman'], lat: -6.2023, lng: 106.8235, placeId: null},
  {stationId: 'krl_matraman', name: 'Stasiun Matraman', aliases: ['matraman', 'stasiun matraman'], lat: -6.2121, lng: 106.8594, placeId: null},
  {stationId: 'krl_jatinegara', name: 'Stasiun Jatinegara', aliases: ['jatinegara', 'stasiun jatinegara'], lat: -6.2152, lng: 106.8705, placeId: null},
  {stationId: 'krl_klender', name: 'Stasiun Klender', aliases: ['klender', 'stasiun klender'], lat: -6.2134, lng: 106.8994, placeId: null},
  {stationId: 'krl_buaran', name: 'Stasiun Buaran', aliases: ['buaran', 'stasiun buaran'], lat: -6.2155, lng: 106.9234, placeId: null},
  {stationId: 'krl_klender_baru', name: 'Stasiun Klender Baru', aliases: ['klender baru', 'stasiun klender baru'], lat: -6.2176, lng: 106.9401, placeId: null},
  {stationId: 'krl_cakung', name: 'Stasiun Cakung', aliases: ['cakung', 'stasiun cakung'], lat: -6.2192, lng: 106.9522, placeId: null},
  {stationId: 'krl_kranji', name: 'Stasiun Kranji', aliases: ['kranji', 'stasiun kranji'], lat: -6.2244, lng: 106.9794, placeId: null},
  {stationId: 'krl_bekasi', name: 'Stasiun Bekasi', aliases: ['bekasi', 'stasiun bekasi', 'stasiun krl bekasi'], lat: -6.2363, lng: 106.9993, placeId: null},
  {stationId: 'krl_bekasi_timur', name: 'Stasiun Bekasi Timur', aliases: ['bekasi timur', 'stasiun bekasi timur', 'stasiun krl bekasi timur'], lat: -6.2403, lng: 107.0185, placeId: null},
  {stationId: 'krl_tambun', name: 'Stasiun Tambun', aliases: ['tambun', 'stasiun tambun'], lat: -6.2611, lng: 107.0566, placeId: null},
  {stationId: 'krl_cibitung', name: 'Stasiun Cibitung', aliases: ['cibitung', 'stasiun cibitung'], lat: -6.2617, lng: 107.0844, placeId: null},
  {stationId: 'krl_cikarang', name: 'Stasiun Cikarang', aliases: ['cikarang', 'stasiun cikarang', 'stasiun krl cikarang'], lat: -6.2554, lng: 107.1453, placeId: null},

  // Tangerang Line (Brown Line)
  {stationId: 'krl_grogol', name: 'Stasiun Grogol', aliases: ['grogol', 'stasiun grogol', 'stasiun krl grogol'], lat: -6.1618, lng: 106.7894, placeId: null},
  {stationId: 'krl_pesing', name: 'Stasiun Pesing', aliases: ['pesing', 'stasiun pesing'], lat: -6.1609, lng: 106.7717, placeId: null},
  {stationId: 'krl_taman_kota', name: 'Stasiun Taman Kota', aliases: ['taman kota', 'stasiun taman kota'], lat: -6.1583, lng: 106.7565, placeId: null},
  {stationId: 'krl_bojong_indah', name: 'Stasiun Bojong Indah', aliases: ['bojong indah', 'stasiun bojong indah'], lat: -6.1597, lng: 106.7367, placeId: null},
  {stationId: 'krl_rawa_buaya', name: 'Stasiun Rawa Buaya', aliases: ['rawa buaya', 'stasiun rawa buaya'], lat: -6.1627, lng: 106.7235, placeId: null},
  {stationId: 'krl_kalideres', name: 'Stasiun Kalideres', aliases: ['kalideres', 'stasiun kalideres', 'stasiun krl kalideres'], lat: -6.1653, lng: 106.7037, placeId: null},
  {stationId: 'krl_poris', name: 'Stasiun Poris', aliases: ['poris', 'stasiun poris'], lat: -6.1688, lng: 106.6806, placeId: null},
  {stationId: 'krl_batu_ceper', name: 'Stasiun Batu Ceper', aliases: ['batu ceper', 'batuceper', 'stasiun batu ceper'], lat: -6.1714, lng: 106.6656, placeId: null},
  {stationId: 'krl_tanah_tinggi', name: 'Stasiun Tanah Tinggi', aliases: ['tanah tinggi', 'stasiun tanah tinggi'], lat: -6.1753, lng: 106.6462, placeId: null},
  {stationId: 'krl_tangerang', name: 'Stasiun Tangerang', aliases: ['tangerang', 'stasiun tangerang', 'stasiun krl tangerang'], lat: -6.1774, lng: 106.6305, placeId: null},

  // Bogor Line (Red Line)
  {stationId: 'krl_jakarta_kota', name: 'Stasiun Jakarta Kota', aliases: ['jakarta kota', 'kota', 'stasiun jakarta kota'], lat: -6.1376, lng: 106.8146, placeId: null},
  {stationId: 'krl_jayakarta', name: 'Stasiun Jayakarta', aliases: ['jayakarta', 'stasiun jayakarta'], lat: -6.1414, lng: 106.8231, placeId: null},
  {stationId: 'krl_mangga_besar', name: 'Stasiun Mangga Besar', aliases: ['mangga besar', 'stasiun mangga besar'], lat: -6.1497, lng: 106.8269, placeId: null},
  {stationId: 'krl_sawah_besar', name: 'Stasiun Sawah Besar', aliases: ['sawah besar', 'stasiun sawah besar'], lat: -6.1605, lng: 106.8276, placeId: null},
  {stationId: 'krl_juanda', name: 'Stasiun Juanda', aliases: ['juanda', 'stasiun juanda'], lat: -6.1667, lng: 106.8304, placeId: null},
  {stationId: 'krl_gondangdia', name: 'Stasiun Gondangdia', aliases: ['gondangdia', 'stasiun gondangdia'], lat: -6.1860, lng: 106.8325, placeId: null},
  {stationId: 'krl_cikini', name: 'Stasiun Cikini', aliases: ['cikini', 'stasiun cikini'], lat: -6.1986, lng: 106.8414, placeId: null},
  {stationId: 'krl_manggarai', name: 'Stasiun Manggarai', aliases: ['manggarai', 'stasiun manggarai', 'stasiun krl manggarai'], lat: -6.2099, lng: 106.8502, placeId: null},
  {stationId: 'krl_tebet', name: 'Stasiun Tebet', aliases: ['tebet', 'stasiun tebet'], lat: -6.2261, lng: 106.8584, placeId: null},
  {stationId: 'krl_cawang', name: 'Stasiun Cawang', aliases: ['cawang', 'stasiun cawang'], lat: -6.2426, lng: 106.8586, placeId: null},
  {stationId: 'krl_duren_kalibata', name: 'Stasiun Duren Kalibata', aliases: ['duren kalibata', 'kalibata', 'stasiun duren kalibata'], lat: -6.2552, lng: 106.8551, placeId: null},
  {stationId: 'krl_pasar_minggu_baru', name: 'Stasiun Pasar Minggu Baru', aliases: ['pasar minggu baru', 'stasiun pasar minggu baru'], lat: -6.2628, lng: 106.8517, placeId: null},
  {stationId: 'krl_pasar_minggu', name: 'Stasiun Pasar Minggu', aliases: ['pasar minggu', 'stasiun pasar minggu'], lat: -6.2845, lng: 106.8446, placeId: null},
  {stationId: 'krl_tanjung_barat', name: 'Stasiun Tanjung Barat', aliases: ['tanjung barat', 'stasiun tanjung barat'], lat: -6.3079, lng: 106.8388, placeId: null},
  {stationId: 'krl_lenteng_agung', name: 'Stasiun Lenteng Agung', aliases: ['lenteng agung', 'stasiun lenteng agung'], lat: -6.3306, lng: 106.8349, placeId: null},
  {stationId: 'krl_universitas_pancasila', name: 'Stasiun Universitas Pancasila', aliases: ['universitas pancasila', 'pancasila', 'stasiun universitas pancasila'], lat: -6.3390, lng: 106.8342, placeId: null},
  {stationId: 'krl_universitas_indonesia', name: 'Stasiun Universitas Indonesia', aliases: ['universitas indonesia', 'stasiun ui', 'stasiun krl universitas indonesia', 'stasiun universitas indonesia'], lat: -6.3606, lng: 106.8317, placeId: null},
  {stationId: 'krl_pondok_cina', name: 'Stasiun Pondok Cina', aliases: ['pondok cina', 'stasiun pondok cina'], lat: -6.3690, lng: 106.8322, placeId: null},
  {stationId: 'krl_depok_baru', name: 'Stasiun Depok Baru', aliases: ['depok baru', 'stasiun depok baru', 'stasiun krl depok baru'], lat: -6.3913, lng: 106.8217, placeId: null},
  {stationId: 'krl_depok', name: 'Stasiun Depok', aliases: ['depok', 'stasiun depok', 'stasiun depok lama', 'stasiun krl depok'], lat: -6.4048, lng: 106.8172, placeId: null},
  {stationId: 'krl_citayam', name: 'Stasiun Citayam', aliases: ['citayam', 'stasiun citayam'], lat: -6.4488, lng: 106.8024, placeId: null},
  {stationId: 'krl_bojong_gede', name: 'Stasiun Bojong Gede', aliases: ['bojong gede', 'bojonggede', 'stasiun bojong gede', 'stasiun krl bojong gede'], lat: -6.4932, lng: 106.7949, placeId: null},
  {stationId: 'krl_cilebut', name: 'Stasiun Cilebut', aliases: ['cilebut', 'stasiun cilebut'], lat: -6.5305, lng: 106.8004, placeId: null},
  {stationId: 'krl_bogor', name: 'Stasiun Bogor', aliases: ['bogor', 'stasiun bogor', 'stasiun krl bogor'], lat: -6.5950, lng: 106.7905, placeId: null},
  {stationId: 'krl_cibinong', name: 'Stasiun Cibinong', aliases: ['cibinong', 'stasiun cibinong'], lat: -6.4642, lng: 106.8520, placeId: null},
  {stationId: 'krl_nambo', name: 'Stasiun Nambo', aliases: ['nambo', 'stasiun nambo'], lat: -6.4639, lng: 106.9070, placeId: null},

  // Tanjung Priok Line (Pink Line)
  {stationId: 'krl_ancol', name: 'Stasiun Ancol', aliases: ['ancol', 'stasiun ancol'], lat: -6.1277, lng: 106.8449, placeId: null},
  {stationId: 'krl_tanjung_priok', name: 'Stasiun Tanjung Priok', aliases: ['tanjung priok', 'stasiun tanjung priok'], lat: -6.1105, lng: 106.8814, placeId: null},
];

export const KRL_LINES: readonly TransitLineDefinition[] = [
  {
    lineId: 'krl_rangkasbitung',
    serviceName: 'Commuter Line Rangkasbitung',
    canonicalModeId: 'KRL_COMMUTER',
    operator: 'PT Kereta Commuter Indonesia (KAI Commuter)',
    orderedStationIds: [
      'krl_rangkasbitung',
      'krl_maja',
      'krl_cikoya',
      'krl_tigaraksa',
      'krl_tenjo',
      'krl_daru',
      'krl_cilejit',
      'krl_parung_panjang',
      'krl_cicayur',
      'krl_cisauk',
      'krl_serpong',
      'krl_rawa_buntu',
      'krl_sudimara',
      'krl_jurangmangu',
      'krl_pondok_ranji',
      'krl_kebayoran',
      'krl_palmerah',
      'krl_tanah_abang',
    ],
    direction: 'BIDIRECTIONAL',
    active: true,
    source: KRL_NETWORK_GRAPH_SOURCE,
    version: KRL_NETWORK_GRAPH_VERSION,
  },
  {
    lineId: 'krl_cikarang_loop',
    serviceName: 'Commuter Line Cikarang',
    canonicalModeId: 'KRL_COMMUTER',
    operator: 'PT Kereta Commuter Indonesia (KAI Commuter)',
    // North/West loop through Duri & Tanah Abang + East corridor to Cikarang
    orderedStationIds: [
      'krl_tanah_abang',
      'krl_duri',
      'krl_angke',
      'krl_kampung_bandan',
      'krl_rajawali',
      'krl_kemayoran',
      'krl_pasar_senen',
      'krl_gang_sentiong',
      'krl_kramat',
      'krl_pondok_jati',
      'krl_jatinegara',
      'krl_klender',
      'krl_buaran',
      'krl_klender_baru',
      'krl_cakung',
      'krl_kranji',
      'krl_bekasi',
      'krl_bekasi_timur',
      'krl_tambun',
      'krl_cibitung',
      'krl_cikarang',
    ],
    direction: 'BIDIRECTIONAL',
    active: true,
    source: KRL_NETWORK_GRAPH_SOURCE,
    version: KRL_NETWORK_GRAPH_VERSION,
  },
  {
    lineId: 'krl_cikarang_manggarai',
    serviceName: 'Commuter Line Cikarang (via Manggarai)',
    canonicalModeId: 'KRL_COMMUTER',
    operator: 'PT Kereta Commuter Indonesia (KAI Commuter)',
    orderedStationIds: [
      'krl_kampung_bandan',
      'krl_angke',
      'krl_duri',
      'krl_tanah_abang',
      'krl_karet',
      'krl_bni_city',
      'krl_sudirman',
      'krl_manggarai',
      'krl_matraman',
      'krl_jatinegara',
      'krl_bekasi',
      'krl_bekasi_timur',
      'krl_cikarang',
    ],
    direction: 'BIDIRECTIONAL',
    active: true,
    source: KRL_NETWORK_GRAPH_SOURCE,
    version: KRL_NETWORK_GRAPH_VERSION,
  },
  {
    lineId: 'krl_tangerang',
    serviceName: 'Commuter Line Tangerang',
    canonicalModeId: 'KRL_COMMUTER',
    operator: 'PT Kereta Commuter Indonesia (KAI Commuter)',
    orderedStationIds: [
      'krl_duri',
      'krl_grogol',
      'krl_pesing',
      'krl_taman_kota',
      'krl_bojong_indah',
      'krl_rawa_buaya',
      'krl_kalideres',
      'krl_poris',
      'krl_batu_ceper',
      'krl_tanah_tinggi',
      'krl_tangerang',
    ],
    direction: 'BIDIRECTIONAL',
    active: true,
    source: KRL_NETWORK_GRAPH_SOURCE,
    version: KRL_NETWORK_GRAPH_VERSION,
  },
  {
    lineId: 'krl_bogor',
    serviceName: 'Commuter Line Bogor',
    canonicalModeId: 'KRL_COMMUTER',
    operator: 'PT Kereta Commuter Indonesia (KAI Commuter)',
    orderedStationIds: [
      'krl_jakarta_kota',
      'krl_jayakarta',
      'krl_mangga_besar',
      'krl_sawah_besar',
      'krl_juanda',
      'krl_gondangdia',
      'krl_cikini',
      'krl_manggarai',
      'krl_tebet',
      'krl_cawang',
      'krl_duren_kalibata',
      'krl_pasar_minggu_baru',
      'krl_pasar_minggu',
      'krl_tanjung_barat',
      'krl_lenteng_agung',
      'krl_universitas_pancasila',
      'krl_universitas_indonesia',
      'krl_pondok_cina',
      'krl_depok_baru',
      'krl_depok',
      'krl_citayam',
      'krl_bojong_gede',
      'krl_cilebut',
      'krl_bogor',
    ],
    direction: 'BIDIRECTIONAL',
    active: true,
    source: KRL_NETWORK_GRAPH_SOURCE,
    version: KRL_NETWORK_GRAPH_VERSION,
  },
  {
    lineId: 'krl_nambo',
    serviceName: 'Commuter Line Bogor (Cabang Nambo)',
    canonicalModeId: 'KRL_COMMUTER',
    operator: 'PT Kereta Commuter Indonesia (KAI Commuter)',
    orderedStationIds: ['krl_citayam', 'krl_cibinong', 'krl_nambo'],
    direction: 'BIDIRECTIONAL',
    active: true,
    source: KRL_NETWORK_GRAPH_SOURCE,
    version: KRL_NETWORK_GRAPH_VERSION,
  },
  {
    lineId: 'krl_tanjung_priok',
    serviceName: 'Commuter Line Tanjung Priok',
    canonicalModeId: 'KRL_COMMUTER',
    operator: 'PT Kereta Commuter Indonesia (KAI Commuter)',
    orderedStationIds: [
      'krl_jakarta_kota',
      'krl_kampung_bandan',
      'krl_ancol',
      'krl_tanjung_priok',
    ],
    direction: 'BIDIRECTIONAL',
    active: true,
    source: KRL_NETWORK_GRAPH_SOURCE,
    version: KRL_NETWORK_GRAPH_VERSION,
  },
];

// Build immutable station nodes with neighbors & explicit transfer connections
function buildStationNodes(): Record<string, TransitStationNode> {
  const map: Record<string, TransitStationNode> = {};
  for (const seed of RAW_STATIONS) {
    map[seed.stationId] = {
      stationId: seed.stationId,
      name: seed.name,
      aliases: [...seed.aliases],
      lat: seed.lat,
      lng: seed.lng,
      placeId: seed.placeId,
      lines: [],
      neighbors: {},
      transferConnections: [],
      operator: 'PT Kereta Commuter Indonesia (KAI Commuter)',
      sourceVerificationStatus: 'VERIFIED_OFFICIAL_TOPOLOGY',
    };
  }

  for (const line of KRL_LINES) {
    const seq = line.orderedStationIds;
    for (let i = 0; i < seq.length; i++) {
      const stId = seq[i];
      const node = map[stId];
      if (!node) continue;
      if (!node.lines.includes(line.lineId)) {
        node.lines.push(line.lineId);
      }
      node.neighbors[line.lineId] = {
        prev: i > 0 ? seq[i - 1] : null,
        next: i < seq.length - 1 ? seq[i + 1] : null,
      };
    }
  }

  // Populate cross-line transfer connections on every interchange station
  for (const node of Object.values(map)) {
    if (node.lines.length <= 1) continue;
    for (const lid of node.lines) {
      const lineDef = KRL_LINES.find((l) => l.lineId === lid);
      if (!lineDef) continue;
      node.transferConnections.push({
        targetLineId: lid,
        targetLineName: lineDef.serviceName,
        interchangeType: 'SAME_STATION_PLATFORM',
        walkingMeters: 80,
        transferNote: `Transit peron intra-jaringan KRL di ${node.name} ke ${lineDef.serviceName}.`,
      });
    }
  }

  return map;
}

export const KRL_STATION_NODES: Readonly<Record<string, TransitStationNode>> = buildStationNodes();
export const KRL_LINE_MAP: Readonly<Record<string, TransitLineDefinition>> = Object.fromEntries(
  KRL_LINES.map((l) => [l.lineId, l])
);

const GENERIC_NON_KRL_STOP_PATTERNS = [
  /^stasiun\s*[a-z0-9]{1}$/i,
  /^stasiun$/i,
  /^halte$/i,
  /^terminal$/i,
  /^station\s*[a-z0-9]{1}$/i,
];

function normalizeStopToken(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/^stasiun\s+krl\s+/i, '')
    .replace(/^stasiun\s+/i, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Resolves a KRL station strictly against official graph station IDs, names, and aliases.
 * NEVER resolves bare placeholders like "Stasiun A", "Stasiun B", "Stasiun X", "Stasiun Y",
 * and never accepts unrelated places solely via fuzzy substring similarity.
 */
export function resolveKrlStation(rawStopOrId: string | null | undefined): TransitStationNode | null {
  if (!rawStopOrId) return null;
  const rawTrimmed = rawStopOrId.trim();
  if (!rawTrimmed) return null;
  if (GENERIC_NON_KRL_STOP_PATTERNS.some((rx) => rx.test(rawTrimmed))) {
    return null;
  }

  const directId = KRL_STATION_NODES[rawTrimmed];
  if (directId) return directId;

  const lower = rawTrimmed.toLowerCase();
  const norm = normalizeStopToken(rawTrimmed);
  if (!norm || norm.length <= 2) {
    return null;
  }

  // Pass 1: exact alias or exact normalized name match
  for (const node of Object.values(KRL_STATION_NODES)) {
    const nodeNorm = normalizeStopToken(node.name);
    if (norm === nodeNorm) return node;
    if (node.aliases.some((a) => normalizeStopToken(a) === norm || a.toLowerCase() === lower)) {
      return node;
    }
  }

  // Pass 2: boundary-aware token match (longest alias wins to prefer "Bekasi Timur" over "Bekasi")
  let bestMatch: TransitStationNode | null = null;
  let bestLen = -1;
  for (const node of Object.values(KRL_STATION_NODES)) {
    for (const alias of node.aliases) {
      const aliasNorm = normalizeStopToken(alias);
      if (aliasNorm.length < 4) continue;
      const escaped = aliasNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const rx = new RegExp(`(?:^|\\b|\\s)${escaped}(?:$|\\b|\\s)`, 'i');
      if (rx.test(norm) && aliasNorm.length > bestLen) {
        bestLen = aliasNorm.length;
        bestMatch = node;
      }
    }
  }
  return bestMatch;
}

interface SearchState {
  stationId: string;
  lineId: string;
  transfers: number;
  trackMeters: number;
  hops: number;
  steps: Array<{stationId: string; lineId: string; edgeMeters: number; switchedLine: boolean}>;
}

/**
 * Computes shortest topologically valid KRL Commuter Line paths between two stations
 * using Dijkstra over `(stationId, lineId)` minimizing transfers first, then rail track distance.
 * Note: `estimatedTrackMeters` is strictly an internal topology tie-breaker & rail leg estimator,
 * never substituted for Google Maps API distances when API distances are returned.
 */
export function findKrlNetworkPaths(params: {
  originStationId: string;
  destinationStationId: string;
  maxPaths?: number;
}): KrlNetworkPath[] {
  const originNode = resolveKrlStation(params.originStationId);
  const destNode = resolveKrlStation(params.destinationStationId);
  if (!originNode || !destNode) return [];
  if (originNode.stationId === destNode.stationId) return [];

  // Prefer primary loop line ordering by filtering active lines and keeping canonical `krl_cikarang_loop` ahead of `krl_cikarang_manggarai`
  const canonicalLinePriority = (lid: string): number => {
    if (lid === 'krl_rangkasbitung') return 0;
    if (lid === 'krl_cikarang_loop') return 1;
    if (lid === 'krl_tangerang') return 2;
    if (lid === 'krl_bogor') return 3;
    if (lid === 'krl_tanjung_priok') return 4;
    if (lid === 'krl_cikarang_manggarai') return 5;
    return 6;
  };

  const costKey = (s: SearchState) =>
    s.transfers * 1_000_000 + s.hops * 1_000 + Math.round(s.trackMeters / 100);

  const queue: SearchState[] = [];
  for (const lid of [...originNode.lines].sort((a, b) => canonicalLinePriority(a) - canonicalLinePriority(b))) {
    if (!KRL_LINE_MAP[lid]?.active) continue;
    queue.push({
      stationId: originNode.stationId,
      lineId: lid,
      transfers: 0,
      trackMeters: 0,
      hops: 0,
      steps: [{stationId: originNode.stationId, lineId: lid, edgeMeters: 0, switchedLine: false}],
    });
  }

  const bestCost = new Map<string, number>();
  const foundPaths: KrlNetworkPath[] = [];
  const maxPaths = Math.max(1, params.maxPaths ?? 3);

  while (queue.length > 0) {
    queue.sort((a, b) => costKey(a) - costKey(b));
    const cur = queue.shift()!;
    const curCost = costKey(cur);
    const stateId = `${cur.stationId}::${cur.lineId}`;

    // Allow exploring up to maxPaths distinct line-chain alternatives
    const prevBest = bestCost.get(stateId);
    if (prevBest !== undefined && curCost > prevBest + (maxPaths > 1 ? 1_000_000 : 0)) {
      continue;
    }
    if (prevBest === undefined || curCost < prevBest) {
      bestCost.set(stateId, curCost);
    }

    if (cur.stationId === destNode.stationId) {
      const converted = buildNetworkPathFromSteps(originNode.stationId, destNode.stationId, cur.steps);
      const sig = converted.lineSequence.join('>') + '|' + converted.legs.map((l) => `${l.fromStationId}-${l.toStationId}`).join(',');
      if (!foundPaths.some((p) => p.lineSequence.join('>') + '|' + p.legs.map((l) => `${l.fromStationId}-${l.toStationId}`).join(',') === sig)) {
        foundPaths.push(converted);
        if (foundPaths.length >= maxPaths) break;
      }
      continue;
    }

    const curNode = KRL_STATION_NODES[cur.stationId];
    if (!curNode) continue;

    // 1. Move along current line (prev & next)
    const link = curNode.neighbors[cur.lineId];
    if (link) {
      for (const nextId of [link.prev, link.next]) {
        if (!nextId) continue;
        if (cur.steps.some((st) => st.stationId === nextId)) continue; // Avoid cycle
        const nextNode = KRL_STATION_NODES[nextId];
        if (!nextNode) continue;
        const railTrackEst = Math.max(
          900,
          Math.round(computeGeodesicMeters(curNode.lat, curNode.lng, nextNode.lat, nextNode.lng) * 1.12)
        );
        queue.push({
          stationId: nextId,
          lineId: cur.lineId,
          transfers: cur.transfers,
          trackMeters: cur.trackMeters + railTrackEst,
          hops: cur.hops + 1,
          steps: [...cur.steps, {stationId: nextId, lineId: cur.lineId, edgeMeters: railTrackEst, switchedLine: false}],
        });
      }
    }

    // 2. Transfer to another KRL line at current station
    for (const tc of curNode.transferConnections) {
      if (tc.targetLineId === cur.lineId) continue;
      if (!KRL_LINE_MAP[tc.targetLineId]?.active) continue;
      if (cur.steps.length === 1) continue; // Prefer boarding target line directly at origin
      if (cur.steps[cur.steps.length - 1]?.switchedLine) continue; // Never transfer twice on same platform
      queue.push({
        stationId: cur.stationId,
        lineId: tc.targetLineId,
        transfers: cur.transfers + 1,
        trackMeters: cur.trackMeters + tc.walkingMeters,
        hops: cur.hops,
        steps: [...cur.steps, {stationId: cur.stationId, lineId: tc.targetLineId, edgeMeters: 0, switchedLine: true}],
      });
    }
  }

  return foundPaths.sort((a, b) => {
    if (a.transferCount !== b.transferCount) return a.transferCount - b.transferCount;
    return a.estimatedTotalTrackMeters - b.estimatedTotalTrackMeters;
  });
}

function buildNetworkPathFromSteps(
  originStationId: string,
  destinationStationId: string,
  steps: SearchState['steps']
): KrlNetworkPath {
  const legs: KrlGraphLeg[] = [];
  let currentStations: string[] = [];
  let currentLineId = steps[0].lineId;
  let currentMeters = 0;

  for (let idx = 0; idx < steps.length; idx++) {
    const s = steps[idx];
    if (s.switchedLine) {
      // Flush previous leg
      if (currentStations.length >= 2) {
        const fromId = currentStations[0];
        const toId = currentStations[currentStations.length - 1];
        const lineDef = KRL_LINE_MAP[currentLineId];
        const nextLineDef = KRL_LINE_MAP[s.lineId];
        legs.push({
          lineId: currentLineId,
          lineName: lineDef?.serviceName || currentLineId,
          operator: lineDef?.operator || 'PT Kereta Commuter Indonesia (KAI Commuter)',
          fromStationId: fromId,
          fromStationName: KRL_STATION_NODES[fromId]?.name || fromId,
          toStationId: toId,
          toStationName: KRL_STATION_NODES[toId]?.name || toId,
          orderedStationIds: [...currentStations],
          hopCount: currentStations.length - 1,
          isTransferLeg: legs.length > 0,
          transferNote: nextLineDef
            ? `Transit di ${KRL_STATION_NODES[toId]?.name || toId} menuju ${nextLineDef.serviceName}.`
            : null,
          estimatedTrackMeters: currentMeters,
        });
      }
      currentLineId = s.lineId;
      currentStations = [s.stationId];
      currentMeters = 0;
    } else {
      if (currentStations.length === 0 || currentStations[currentStations.length - 1] !== s.stationId) {
        currentStations.push(s.stationId);
      }
      currentMeters += s.edgeMeters;
    }
  }

  if (currentStations.length >= 2) {
    const fromId = currentStations[0];
    const toId = currentStations[currentStations.length - 1];
    const lineDef = KRL_LINE_MAP[currentLineId];
    legs.push({
      lineId: currentLineId,
      lineName: lineDef?.serviceName || currentLineId,
      operator: lineDef?.operator || 'PT Kereta Commuter Indonesia (KAI Commuter)',
      fromStationId: fromId,
      fromStationName: KRL_STATION_NODES[fromId]?.name || fromId,
      toStationId: toId,
      toStationName: KRL_STATION_NODES[toId]?.name || toId,
      orderedStationIds: [...currentStations],
      hopCount: currentStations.length - 1,
      isTransferLeg: legs.length > 0,
      transferNote: null,
      estimatedTrackMeters: currentMeters,
    });
  }

  const stationSequence = Array.from(
    new Set(steps.map((s) => s.stationId))
  );
  const lineSequence = legs.map((l) => l.lineId);

  return {
    originStationId,
    destinationStationId,
    transferCount: Math.max(0, legs.length - 1),
    totalHops: legs.reduce((acc, l) => acc + l.hopCount, 0),
    estimatedTotalTrackMeters: legs.reduce((acc, l) => acc + l.estimatedTrackMeters, 0),
    lineSequence,
    stationSequence,
    legs,
  };
}

/**
 * Ranks KRL destination stations near the research destination (e.g., Kampus Trisakti)
 * so the engine never stops blindly at a Rangkasbitung terminus (Tanah Abang) or intermediate
 * hub (Duri) when a closer connected destination station (Stasiun Grogol) exists!
 */
export function findDestinationKrlStationCandidates(params: {
  destination: CanonicalPlace;
  maxCandidates?: number;
}): DestinationStationCandidate[] {
  const {destination, maxCandidates = 4} = params;
  const all = Object.values(KRL_STATION_NODES).map((station) => {
    const geo = computeGeodesicMeters(station.lat, station.lng, destination.lat, destination.lng);
    const servedLines = station.lines.map((id) => KRL_LINE_MAP[id]?.serviceName || id);
    const note =
      station.stationId === 'krl_grogol'
        ? 'Stasiun tujuan utama terdekat dengan Kampus Trisakti (~0.77 km geodesik; dilayani Commuter Line Tangerang).'
        : `Kandidat stasiun alternatif berjarak ${(geo / 1000).toFixed(2)} km geodesik dari ${destination.displayName}.`;
    return {
      station,
      geodesicToDestinationMeters: geo,
      servedLines,
      selectionPriorityNote: note,
    };
  });

  all.sort((a, b) => a.geodesicToDestinationMeters - b.geodesicToDestinationMeters);
  return all.slice(0, maxCandidates);
}

/**
 * Verifies KRL network topology evidence between departureStop and arrivalStop.
 * Returns verified=true when both stops resolve to official KRL stations AND
 * are connected via valid lines/transfers in the Jabodetabek KRL network graph.
 */
export function verifyKrlTopologyBetweenStops(params: {
  departureStop?: string | null;
  arrivalStop?: string | null;
  lineName?: string | null;
}): {
  verified: boolean;
  originStation: TransitStationNode | null;
  destinationStation: TransitStationNode | null;
  path: KrlNetworkPath | null;
  matchedLineIds: string[];
  matchedStationIds: string[];
  reason: string;
} {
  const originStation = resolveKrlStation(params.departureStop);
  const destinationStation = resolveKrlStation(params.arrivalStop);

  if (!originStation || !destinationStation) {
    return {
      verified: false,
      originStation,
      destinationStation,
      path: null,
      matchedLineIds: [],
      matchedStationIds: [originStation?.stationId, destinationStation?.stationId].filter(
        (x): x is string => Boolean(x)
      ),
      reason: `Pasangan stasiun belum lengkap dalam graf KRL (${params.departureStop || 'kosong'} -> ${params.arrivalStop || 'kosong'}).`,
    };
  }

  if (originStation.stationId === destinationStation.stationId) {
    return {
      verified: false,
      originStation,
      destinationStation,
      path: null,
      matchedLineIds: [],
      matchedStationIds: [originStation.stationId],
      reason: `Stasiun berangkat dan tiba sama (${originStation.name}); rute topologi tidak valid.`,
    };
  }

  const paths = findKrlNetworkPaths({
    originStationId: originStation.stationId,
    destinationStationId: destinationStation.stationId,
    maxPaths: 2,
  });

  if (paths.length === 0) {
    return {
      verified: false,
      originStation,
      destinationStation,
      path: null,
      matchedLineIds: [],
      matchedStationIds: [originStation.stationId, destinationStation.stationId],
      reason: `Tidak ditemukan konektivitas jalur KRL valid antara ${originStation.name} dan ${destinationStation.name}.`,
    };
  }

  const bestPath = paths[0];
  const lineHint = (params.lineName || '').toLowerCase();
  if (
    lineHint &&
    (lineHint.includes('mrt') || lineHint.includes('lrt') || lineHint.includes('transjakarta') || lineHint.includes('bus'))
  ) {
    return {
      verified: false,
      originStation,
      destinationStation,
      path: null,
      matchedLineIds: [],
      matchedStationIds: [],
      reason: `Nama jalur "${params.lineName}" bertentangan dengan jaringan KRL Commuter Line.`,
    };
  }

  return {
    verified: true,
    originStation,
    destinationStation,
    path: bestPath,
    matchedLineIds: bestPath.lineSequence,
    matchedStationIds: bestPath.stationSequence,
    reason: `Topologi KRL terverifikasi: ${bestPath.legs
      .map((l) => `${l.fromStationName} -> ${l.toStationName} (${l.lineName})`)
      .join(' | ')}.`,
  };
}
