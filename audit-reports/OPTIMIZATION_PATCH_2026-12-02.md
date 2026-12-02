# Trisakti Route Lab — optimization patch 2026-12-02

## Tujuan

Mengurangi request Google Maps yang berulang, memperjelas klasifikasi moda responden, dan mengurangi penulisan snapshot besar yang berulang ke browser storage.

## Aturan parsing moda

- `A | B` dan daftar alternatif dengan koma/`+`/`&` mengambil opsi pertama.
- `A -> B` / `A → B` adalah perjalanan multimoda berurutan.
- Pemisah di dalam tanda kurung tidak dianggap sebagai pemisah pilihan/urutan.
- Nilai asli tetap disimpan pada `surveyModeRaw`; alasan pemilihan opsi pertama ditambahkan ke `modeDecisionReason`.

## Inferensi transit generik

- `Transportasi Umum Massal` dan `Angkutan Umum` yang tidak menyebut operator/jenis kendaraan tidak langsung ditandai gagal.
- Asal yang dikenali pada koridor KRL Jabodetabek (Bogor, Depok, Bekasi, Tangerang/Serpong, dan stasiun/area koridor terkait) diarahkan ke preferensi `RAIL`.
- Area lain menggunakan `TRANSIT_UNKNOWN` dengan opsi `BUS`, `RAIL`, `SUBWAY`, `LIGHT_RAIL`, dan `TRAIN`, sehingga Google Maps memilih rute transit paling efisien.
- `Kendaraan Pribadi` generik memakai proksi TWO_WHEELER; `Ride-Hailing / Taksi / Bajaj` generik memakai OJOL/TWO_WHEELER. Label mentah tetap dipertahankan dan alasan inferensi ditulis pada hasil determinasi.
- Moda spesifik dari responden tetap diprioritaskan. Inferensi hanya berlaku pada label generik.

## Penggunaan cache backup

- File `public/assets/route-cache-seed.json` dibangun dari `placeCache` (115 entri), `routeCache` (253 entri), dan tujuan Kampus A dari backup JSON yang diunggah.
- Tidak ada daftar responden atau PII yang disertakan.
- Cache lama tanpa suffix versi algoritma dapat digunakan kembali untuk rute non-multimoda bila mode dan preferensi transit cocok.
- Cache planless tidak digunakan untuk perjalanan yang wajib dihitung per segmen.
- Pencocokan lintas Place ID membutuhkan alamat identik atau koordinat berjarak maksimal 100 meter serta token nama tempat yang cocok.
- Hasil transit spesifik harus sudah terverifikasi atau dapat divalidasi ulang dari `vehicleType`; hasil mismatch/last-mile-invalid tidak dipakai.

## Persistensi dan kebersihan

- Place cache dibatasi 500 entri, route cache 800 entri, TTL 30 hari.
- Seed dan cache lokal digabung dengan memilih timestamp terbaru.
- Snapshot IndexedDB di-coalesce (1 detik), workspace localStorage (800 ms), dan place/route cache localStorage (1,2 detik). Penulisan checkpoint/reservasi kuota tetap langsung.
- Workspace lokal di-flush saat `pagehide`.
- Perkiraan ukuran snapshot IndexedDB dihitung dari jumlah record agar tidak perlu `JSON.stringify` seluruh workspace hanya untuk metrik ukuran.

## Dry-run pada file master yang diunggah

- 793 baris responden dianalisis untuk klasifikasi moda.
- 731 baris memiliki moda eksplisit; 62 baris memakai inferensi/proksi yang diberi alasan; 0 baris tersisa unresolved pada uji klasifikasi moda.
- Ringkasan mode hasil dry-run: DRIVE 151, TWO_WHEELER 380, TRANSIT 235, WALK 27.
- 234 baris memiliki pola perjalanan multimoda berurutan.
- Pada backup 485 grup rute: 462 grup memiliki selected place dan 172 hasil cache lama lolos validasi kecocokan mode/alamat (37,2% dari grup yang sudah memiliki titik asal). Cache planless tidak dipakai untuk pola yang wajib dihitung per segmen.
- Uji contoh Bogor: `Transportasi Umum Massal` dari `Kota Bogor` diinferensikan menjadi KRL/RAIL dan cocok ke cache lama `Kantor Wali Kota Bogor` → stasiun Grogol (59,08 km), walaupun Place ID berbeda tetapi koordinat kantor berjarak sekitar 42 meter.
- Angka dry-run tersebut hanya mengukur klasifikasi moda/cache berdasarkan file yang diunggah; bukan klaim bahwa semua alamat layak dicari atau semua rute sudah diverifikasi ulang.

## File yang diubah

- `src/utils/modeMapper.ts`
- `src/utils/routeEngine.ts`
- `src/utils/storageService.ts`
- `src/App.tsx`
- `src/utils/excelService.ts`
- `src/utils/csvService.ts`
- `src/utils/multiLegService.ts`
- `src/services/googleMapsService.ts`
- `src/utils/routingLogic.test.ts`
- `README.md`
- `MASTER_DATA_IMPORT_GUIDE.md`
- `BUILD_STATUS.md`

## Status verifikasi

Test tambahan ditulis tetapi test suite, typecheck, dan production build belum dapat dijalankan tanpa dependency project. Jangan deploy sebelum menjalankan `npm install`, `npm run typecheck`, `npm test`, dan `npm run build`.
