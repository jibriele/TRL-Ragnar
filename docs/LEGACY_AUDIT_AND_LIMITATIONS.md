# Audit Arsitektur Lama & Batasan Metodologis Nyata

Dokumen ini merangkum masalah pada desain lama yang telah dibersihkan pada Fresh Build v3 serta batasan nyata yang tetap harus dipahami peneliti.

## Ringkasan Perbaikan dari Desain Lama ke Fresh Build v3

1. **Antarmuka Disatukan ke 3 Tahap Minimalis**: Dashboard multi-tab kompleks pada versi lama dihapus sepenuhnya dan digantikan oleh 3 tahap fokus (`1. Upload Master`, `2. Hitung Jarak`, `3. Hasil & Unduh`) + drawer `Pengaturan`.
2. **Keamanan Kredensial & Privasi**: Tidak ada input atau penyimpanan raw API key di browser (`localStorage`/`IndexedDB`/ekspor). Kunci Google Maps Platform dikelola di sisi server melalui proxy `/api/maps/*` (`process.env.GOOGLE_MAPS_API_KEY`).
3. **Kepatuhan Metodologi `Respondent First, Distance Second`**: Pemilihan rute tidak lagi mengutamakan durasi tercepat, tidak melakukan substitusi moda, memisahkan `LRT Jakarta` vs `LRT Jabodebek`, menolak pembuktian `BUS`/`RAIL` generik sebagai `TransJakarta`/`KRL`, dan mengosongkan jarak pada baris `INCOMPLETE` / `TRANSFER_BELUM_TERVERIFIKASI` / `PERLU_REVIEW`.
4. **Kepatuhan Cache 30 Hari & Ganti Koneksi Aman**: Seluruh hasil provider diberi masa berlaku maksimum 30 hari (`expiresAt`). Pergantian project/koneksi tidak lagi mengubah `routeFingerprint` maupun menghapus pekerjaan yang sudah selesai. Validator JSON lama memisahkan secara ketat `ELIGIBLE_REUSE`, `HISTORICAL_ONLY`, `EXPIRED`, `MISMATCHED`, dan `REJECTED`.

## Batasan Nyata yang Harus Diketahui Peneliti

1. **Sensitivitas Jadwal Transit**: Rute angkutan umum (`TRANSIT`) dari Google Maps Routes API bergantung pada ketersediaan data GTFS operator dan parameter waktu keberangkatan yang dipilih. Waktu representatif penelitian (*Selasa 07:30 WIB* atau *Rabu 10:00 WIB*) **bukan** asumsi jam berangkat aktual masing-masing responden.
2. **Keterbatasan Cakupan Layanan Lokal**: Trayek angkot lokal, mikrolet tertentu, atau layanan yang belum terintegrasi penuh pada feed transit Google Maps dapat menghasilkan `SERVICE_UNVERIFIED` atau `MODE_TIDAK_TERSEDIA`. Sistem sengaja menahannya ke `PERLU_REVIEW` daripada mengarang rute.
3. **Proksi Administratif vs Alamat Aktual**: Baris dengan presisi `SUBDISTRICT_PROXY` atau `CITY_PROXY` dihitung dari pusat administratif konsisten (Kantor Kecamatan / Kantor Wali Kota / Kantor Bupati) dan diberi status `BERHASIL_DENGAN_PROKSI`. Nilai tersebut tidak merepresentasikan koordinat rumah aktual responden.
4. **Proksi Jaringan Teknis (`NETWORK_PROXY`)**: Ojek online (`Ojol`) dipetakan ke jaringan `TWO_WHEELER` dan taksi ke jaringan `DRIVE` dengan label eksplisit `NETWORK_PROXY`, bukan bukti operator aplikasi ride-hailing aktual.
5. **Kapasitas Penyimpanan Lokal Browser (IndexedDB)**: Penyimpanan lokal tunduk pada kuota browser perangkat pengguna. Jika terjadi `QuotaExceededError`, sistem melindungi data sebelumnya dan memperingatkan pengguna agar segera mengunduh workbook `.xlsx`.
6. **Mode Simulasi Dry-Run**: Mode Simulasi Dry-Run menghasilkan jarak sintetis deterministik untuk menguji seluruh pipeline (0 panggilan ke Google Maps Platform) dan ditandai eksplisit sebagai `Sumber_Hasil = DRY_RUN_MOCK` agar tidak pernah tercampur dengan hasil `API` live.
