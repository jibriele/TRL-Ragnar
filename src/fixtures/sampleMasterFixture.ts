import * as XLSX from 'xlsx';

export interface SampleMasterRow {
  ID_Master: string;
  Nama_Responden: string;
  Email: string;
  Lokasi_Asal_Mentah: string;
  Kecamatan_Teridentifikasi: string;
  Kota_Kabupaten_Teridentifikasi: string;
  Moda_Utama_Terstandar: string;
  Moda_Detail_Pergi_1: string;
  Moda_Transit_Pergi_2_sd_5: string;
  Moda_Detail_Pulang_1: string;
  Kategori_Energi_Kendaraan: string;
  Frekuensi_Hari_Per_Minggu_Est: number;
}

/**
 * 15 synthetic, non-real survey rows deliberately designed to exercise all 10
 * Final Acceptance Scenarios without touching real respondent PII:
 * - Explicit single mode (Sepeda Motor)
 * - Exact duplicate origin + mode respondents (deduplication test)
 * - Pipe alternatives (`KRL | MRT`)
 * - Multimodal sequence (`KRL -> TransJakarta -> Ojol`)
 * - Generic public transport (`Transportasi Umum Massal`) in KRL & non-KRL areas
 * - Meaningless placeholders (`Rumah`, `Kec`) blocked before API
 * - Homonym `Bogor` (unresolved) vs `Kota Bogor` (CITY_PROXY) vs `Cibinong` (Kabupaten Bogor)
 * - Generic `Kendaraan Pribadi` & `Bajaj` & ambiguous `/` separator (`KRL / Bus`) -> PERLU_REVIEW
 * - Outbound-only verification (`Moda_Detail_Pulang_1` deliberately differs from outbound)
 * - Synthetic PII columns (`Nama_Responden`, `Email`) for privacy & anonymization verification
 */
export const SAMPLE_MASTER_ROWS: readonly SampleMasterRow[] = [
  {
    ID_Master: 'TRK-001',
    Nama_Responden: 'Contoh Responden 01',
    Email: 'contoh01@example.test',
    Lokasi_Asal_Mentah: 'Jl. Margonda Raya No. 120, Beji',
    Kecamatan_Teridentifikasi: 'Beji',
    Kota_Kabupaten_Teridentifikasi: 'Kota Depok',
    Moda_Utama_Terstandar: 'Kendaraan Pribadi',
    Moda_Detail_Pergi_1: 'Sepeda Motor',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: 'KRL Commuter Line', // Deliberately different — MUST be ignored!
    Kategori_Energi_Kendaraan: 'BBM',
    Frekuensi_Hari_Per_Minggu_Est: 5,
  },
  {
    ID_Master: 'TRK-002',
    Nama_Responden: 'Contoh Responden 02',
    Email: 'contoh02@example.test',
    Lokasi_Asal_Mentah: 'Jl. Margonda Raya No. 120, Beji',
    Kecamatan_Teridentifikasi: 'Beji',
    Kota_Kabupaten_Teridentifikasi: 'Kota Depok',
    Moda_Utama_Terstandar: 'Kendaraan Pribadi',
    Moda_Detail_Pergi_1: 'Sepeda Motor',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: 'Sepeda Motor',
    Kategori_Energi_Kendaraan: 'BBM',
    Frekuensi_Hari_Per_Minggu_Est: 5,
  },
  {
    ID_Master: 'TRK-003',
    Nama_Responden: 'Contoh Responden 03',
    Email: 'contoh03@example.test',
    Lokasi_Asal_Mentah: 'Jl. Margonda Raya No. 120, Beji',
    Kecamatan_Teridentifikasi: 'Beji',
    Kota_Kabupaten_Teridentifikasi: 'Kota Depok',
    Moda_Utama_Terstandar: 'Kendaraan Pribadi',
    Moda_Detail_Pergi_1: 'Sepeda Motor',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: 'Mobil Pribadi',
    Kategori_Energi_Kendaraan: 'BBM',
    Frekuensi_Hari_Per_Minggu_Est: 4,
  },
  {
    ID_Master: 'TRK-004',
    Nama_Responden: 'Contoh Responden 04',
    Email: 'contoh04@example.test',
    Lokasi_Asal_Mentah: 'Blok M Plaza, Kebayoran Baru',
    Kecamatan_Teridentifikasi: 'Kebayoran Baru',
    Kota_Kabupaten_Teridentifikasi: 'Jakarta Selatan',
    Moda_Utama_Terstandar: 'Transportasi Umum Massal',
    Moda_Detail_Pergi_1: 'KRL | MRT',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: 'TransJakarta',
    Kategori_Energi_Kendaraan: 'Listrik',
    Frekuensi_Hari_Per_Minggu_Est: 5,
  },
  {
    ID_Master: 'TRK-005',
    Nama_Responden: 'Contoh Responden 05',
    Email: 'contoh05@example.test',
    Lokasi_Asal_Mentah: 'Stasiun Bekasi, Bekasi Barat',
    Kecamatan_Teridentifikasi: 'Bekasi Barat',
    Kota_Kabupaten_Teridentifikasi: 'Kota Bekasi',
    Moda_Utama_Terstandar: 'Multi-Moda',
    Moda_Detail_Pergi_1: 'KRL -> TransJakarta -> Ojol (Gojek/Grab)',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: 'Ojol',
    Kategori_Energi_Kendaraan: 'Campuran',
    Frekuensi_Hari_Per_Minggu_Est: 4,
  },
  {
    ID_Master: 'TRK-006',
    Nama_Responden: 'Contoh Responden 06',
    Email: 'contoh06@example.test',
    Lokasi_Asal_Mentah: 'Perumahan BSD City, Serpong',
    Kecamatan_Teridentifikasi: 'Serpong',
    Kota_Kabupaten_Teridentifikasi: 'Kota Tangerang Selatan',
    Moda_Utama_Terstandar: 'Transportasi Umum Massal',
    Moda_Detail_Pergi_1: 'Transportasi Umum Massal',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: 'Transportasi Umum Massal',
    Kategori_Energi_Kendaraan: 'Umum',
    Frekuensi_Hari_Per_Minggu_Est: 5,
  },
  {
    ID_Master: 'TRK-007',
    Nama_Responden: 'Contoh Responden 07',
    Email: 'contoh07@example.test',
    Lokasi_Asal_Mentah: 'Cisarua',
    Kecamatan_Teridentifikasi: 'Cisarua',
    Kota_Kabupaten_Teridentifikasi: 'Kabupaten Bogor',
    Moda_Utama_Terstandar: 'Transportasi Umum Massal',
    Moda_Detail_Pergi_1: 'Transportasi Umum Massal',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: '',
    Kategori_Energi_Kendaraan: 'Umum',
    Frekuensi_Hari_Per_Minggu_Est: 3,
  },
  {
    ID_Master: 'TRK-008',
    Nama_Responden: 'Contoh Responden 08',
    Email: 'contoh08@example.test',
    Lokasi_Asal_Mentah: 'Rumah',
    Kecamatan_Teridentifikasi: '',
    Kota_Kabupaten_Teridentifikasi: '',
    Moda_Utama_Terstandar: 'Kendaraan Pribadi',
    Moda_Detail_Pergi_1: 'Mobil Pribadi',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: 'Mobil Pribadi',
    Kategori_Energi_Kendaraan: 'BBM',
    Frekuensi_Hari_Per_Minggu_Est: 5,
  },
  {
    ID_Master: 'TRK-009',
    Nama_Responden: 'Contoh Responden 09',
    Email: 'contoh09@example.test',
    Lokasi_Asal_Mentah: 'Kec',
    Kecamatan_Teridentifikasi: '',
    Kota_Kabupaten_Teridentifikasi: '',
    Moda_Utama_Terstandar: 'TransJakarta',
    Moda_Detail_Pergi_1: 'TransJakarta',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: '',
    Kategori_Energi_Kendaraan: 'Umum',
    Frekuensi_Hari_Per_Minggu_Est: 4,
  },
  {
    ID_Master: 'TRK-010',
    Nama_Responden: 'Contoh Responden 10',
    Email: 'contoh10@example.test',
    Lokasi_Asal_Mentah: 'Bogor',
    Kecamatan_Teridentifikasi: '',
    Kota_Kabupaten_Teridentifikasi: 'Bogor',
    Moda_Utama_Terstandar: 'KRL Commuter Line',
    Moda_Detail_Pergi_1: 'KRL Commuter Line',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: '',
    Kategori_Energi_Kendaraan: 'Listrik',
    Frekuensi_Hari_Per_Minggu_Est: 5,
  },
  {
    ID_Master: 'TRK-011',
    Nama_Responden: 'Contoh Responden 11',
    Email: 'contoh11@example.test',
    Lokasi_Asal_Mentah: 'Kota Bogor',
    Kecamatan_Teridentifikasi: '',
    Kota_Kabupaten_Teridentifikasi: 'Kota Bogor',
    Moda_Utama_Terstandar: 'KRL Commuter Line',
    Moda_Detail_Pergi_1: 'KRL Commuter Line',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: 'KRL Commuter Line',
    Kategori_Energi_Kendaraan: 'Listrik',
    Frekuensi_Hari_Per_Minggu_Est: 5,
  },
  {
    ID_Master: 'TRK-012',
    Nama_Responden: 'Contoh Responden 12',
    Email: 'contoh12@example.test',
    Lokasi_Asal_Mentah: 'Jl. Tanjung Duren Raya No. 45',
    Kecamatan_Teridentifikasi: 'Grogol Petamburan',
    Kota_Kabupaten_Teridentifikasi: 'Jakarta Barat',
    Moda_Utama_Terstandar: 'Kendaraan Pribadi',
    Moda_Detail_Pergi_1: 'Kendaraan Pribadi',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: '',
    Kategori_Energi_Kendaraan: 'BBM',
    Frekuensi_Hari_Per_Minggu_Est: 5,
  },
  {
    ID_Master: 'TRK-013',
    Nama_Responden: 'Contoh Responden 13',
    Email: 'contoh13@example.test',
    Lokasi_Asal_Mentah: 'Rawamangun, Pulo Gadung',
    Kecamatan_Teridentifikasi: 'Pulo Gadung',
    Kota_Kabupaten_Teridentifikasi: 'Jakarta Timur',
    Moda_Utama_Terstandar: 'TransJakarta',
    Moda_Detail_Pergi_1: 'TransJakarta',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: '',
    Kategori_Energi_Kendaraan: 'Umum',
    Frekuensi_Hari_Per_Minggu_Est: 4,
  },
  {
    ID_Master: 'TRK-014',
    Nama_Responden: 'Contoh Responden 14',
    Email: 'contoh14@example.test',
    Lokasi_Asal_Mentah: 'Jl. Kyai Tapa, Tomang',
    Kecamatan_Teridentifikasi: 'Grogol Petamburan',
    Kota_Kabupaten_Teridentifikasi: 'Jakarta Barat',
    Moda_Utama_Terstandar: 'Bajaj',
    Moda_Detail_Pergi_1: 'Bajaj',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: '',
    Kategori_Energi_Kendaraan: 'BBG',
    Frekuensi_Hari_Per_Minggu_Est: 3,
  },
  {
    ID_Master: 'TRK-015',
    Nama_Responden: 'Contoh Responden 15',
    Email: 'contoh15@example.test',
    Lokasi_Asal_Mentah: 'Apartemen Kelapa Gading Square',
    Kecamatan_Teridentifikasi: 'Kelapa Gading',
    Kota_Kabupaten_Teridentifikasi: 'Jakarta Utara',
    Moda_Utama_Terstandar: 'Mobil Pribadi',
    Moda_Detail_Pergi_1: 'Mobil Pribadi',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: 'Taksi Online',
    Kategori_Energi_Kendaraan: 'BBM',
    Frekuensi_Hari_Per_Minggu_Est: 5,
  },
  {
    ID_Master: 'TRK-016',
    Nama_Responden: 'Contoh Responden 16',
    Email: 'contoh16@example.test',
    Lokasi_Asal_Mentah: 'Perumahan Depok Jaya, Pancoran Mas',
    Kecamatan_Teridentifikasi: 'Pancoran Mas',
    Kota_Kabupaten_Teridentifikasi: 'Kota Depok',
    Moda_Utama_Terstandar: 'Transportasi Umum Massal',
    Moda_Detail_Pergi_1: 'Sepeda Motor -> KRL Commuter Line -> TransJakarta',
    Moda_Transit_Pergi_2_sd_5: '',
    Moda_Detail_Pulang_1: 'TransJakarta -> KRL Commuter Line -> Sepeda Motor',
    Kategori_Energi_Kendaraan: 'Campuran',
    Frekuensi_Hari_Per_Minggu_Est: 5,
  },
];

/**
 * Generates an in-memory .xlsx buffer containing both `Master_Data_Survei` and `PETUNJUK`
 * sheets so users and tests can exercise real Excel sheet/header/column detection immediately.
 */
export function buildSampleMasterExcelBuffer(): Uint8Array {
  const wb = XLSX.utils.book_new();
  const wsData = XLSX.utils.json_to_sheet([...SAMPLE_MASTER_ROWS]);
  const wsGuide = XLSX.utils.aoa_to_sheet([
    ['Petunjuk Pengisian Master Survei Transportasi Trisakti'],
    ['Sheet ini hanya panduan dan tidak boleh dipilih sebagai sheet master utama.'],
  ]);
  XLSX.utils.book_append_sheet(wb, wsGuide, 'PETUNJUK');
  XLSX.utils.book_append_sheet(wb, wsData, 'Master_Data_Survei');
  const arr = XLSX.write(wb, {bookType: 'xlsx', type: 'array'}) as ArrayBuffer;
  return new Uint8Array(arr);
}
