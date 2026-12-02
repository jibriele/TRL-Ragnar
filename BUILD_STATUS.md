# Patch lanjutan — 2 Desember 2026

## Perubahan terbaru

- Parser moda membedakan alternatif dan urutan: `A | B`/koma memilih A; panah `A -> B` mempertahankan perjalanan berurutan.
- Jawaban transit generik diidentifikasi berdasarkan asal. Koridor KRL Jabodetabek dipetakan ke KRL/RAIL; area lain memakai pilihan transit umum Google Maps tanpa mengunci operator. Kendaraan pribadi generik memakai proksi TWO_WHEELER; Ride-Hailing/Taksi/Bajaj generik memakai proksi OJOL/TWO_WHEELER.
- Backup JSON terbaru dipakai sebagai seed cache otomatis: tujuan Kampus A, 115 place cache, dan 253 route cache. Cache lama dapat dipakai melalui key legacy jika moda cocok; pola multimoda tidak pernah memakai cache planless.
- Cache rute dapat dicocokkan lintas Place ID berdasarkan alamat identik atau kantor administratif yang sangat berdekatan dengan nama yang cocok.
- Cache kedaluwarsa dibersihkan, cache browser dan seed digabung dengan timestamp terbaru. Place/route cache localStorage juga di-coalesce (1,2 detik); placeholder `Rumah`, `Kec`, `Kecamatan`, atau `Kota` tanpa wilayah nyata dilewati.
- Snapshot IndexedDB dan localStorage ditulis dengan debounce/coalescing. Checkpoint dan reservasi kuota tetap menggunakan penulisan langsung.
- Tujuan Kampus A ikut disertakan dalam seed sehingga aplikasi tidak perlu mengulang pencarian tujuan jika data backup masih cocok.

## Validasi patch terbaru

- Test baru ditambahkan untuk separator alternatif/urutan, inferensi KRL dari Bogor, proksi moda generik, placeholder lokasi, dan cache legacy berdasarkan alamat/koordinat. Dry-run master: 793/793 baris memiliki klasifikasi moda; 62 inferensi/proksi; 234 perjalanan multimoda.
- **Belum mengklaim lulus typecheck/build penuh**: dependency project belum tersedia di lingkungan kerja saat patch dibuat. Jalankan `npm install`, `npm run typecheck`, `npm test`, dan `npm run build` pada environment project sebelum deployment.
- Cache seed tidak berisi daftar responden, nama, email, NIM/NIK, nomor telepon, atau baris mentah master; hanya data tujuan dan cache Google Places/Routes yang sudah ada di backup.

---

# Patch Review & Validation Status — Trisakti Route Lab

Tanggal pemeriksaan: 1 Desember 2026

## Ringkasan sumber yang diperiksa

- Source code: `trisakti-route-lab-boar.zip`
- Master survei: `Master_Data_Transportasi_Trisakti.xlsx` (unggahan pengguna; sheet `Master_Data_Gabungan`)
- Workbook master berisi 793 baris responden dan 55 kolom pada sheet master.
- Distribusi kelengkapan lokasi pada file yang diperiksa:
  - 533 baris memiliki kecamatan dan kota/kabupaten.
  - 180 baris hanya memiliki kota/kabupaten.
  - 57 baris berstatus dipetakan dari kelurahan/kawasan.
  - 23 baris berstatus tidak spesifik/perlu klarifikasi.

## Perbaikan source code

### 1. Penghentian desain multi-slot API key

- `apiKeyManager.ts` sekarang hanya membangun satu key aktif.
- Environment variable yang wajib hanya `VITE_GOOGLE_MAPS_API_KEY`.
- `vite.config.ts` tidak lagi membaca `GOOGLE_MAPS_API_KEY`, Cloud Project ID, atau key slot 2–5.
- `.env.example` dan `src/vite-env.d.ts` dibersihkan.
- `ApiMigrationCenter.tsx` hanya menampilkan satu textbox API key pengganti.
- Format session key lama dimigrasikan dengan mengambil slot 1 saja; slot cadangan lama tidak digunakan.
- Saat quota/auth error, batch dijeda, checkpoint dan workspace disimpan, lalu satu textbox pengganti tersedia.
- Saat key diganti, penghitung request lokal dipertahankan secara konservatif karena aplikasi tidak dapat memastikan apakah key baru berasal dari Cloud Project berbeda.
- Jika key pengganti ditolak, status AUTH_FAILURE membuka kembali form key.
- Error pada pencarian tujuan kampus juga diarahkan ke mekanisme refill, tidak hanya error pada routing.

Catatan: aplikasi tidak dapat membuat API key, project, atau billing Google Cloud secara otomatis. Key baru tetap harus dibuat dan ditempelkan oleh pemilik project. Key kedua dari Cloud Project yang sama tidak menambah kuota project.

### 2. Perbaikan antrean lokasi

- Perbaikan bug penting: rute dengan status `MENUNGGU_PERSETUJUAN_KOTA` sebelumnya masuk daftar verifikasi otomatis tetapi kemudian dilewati oleh filter yang hanya mengizinkan `BELUM_DIVERIFIKASI`. Sekarang status kota-only dan kandidat yang perlu dicoba ulang dapat masuk proses verifikasi otomatis.
- Label kota/kabupaten ambigu seperti `Kota/Kab. Tangerang (Perlu Klarifikasi)` tidak lagi dipaksa menjadi kota atau kabupaten. Sistem mencari wilayah yang cocok dan memilih kandidat administratif yang paling dekat ke Kampus A.
- `DKI Jakarta (Perlu Klarifikasi)` dapat dicocokkan terhadap kandidat wilayah Jakarta.
- Lokasi teks mentah tertentu yang dapat dikenali (misalnya nama kabupaten/kota yang jelas, kecamatan dan kabupaten yang tertulis eksplisit, serta landmark Bandara Soekarno-Hatta) dinormalisasi menjadi query proksi.
- Lokasi tanpa konteks yang layak seperti `Rumah`, `Kos`, tanda strip, atau teks yang bukan nama wilayah tetap `PERLU_REVIEW`; tidak dibuat koordinat palsu dan tidak boleh menghentikan pemrosesan rute lain.
- Error kuota/auth saat pemrosesan rute tidak lagi mengubah rute aktif menjadi `GAGAL` permanen; rute tetap `BELUM_DIPROSES` agar dapat dilanjutkan setelah key diganti.
- Batas request lokal harian dibedakan dari kuota Google. Batas lokal tidak boleh memicu permintaan API key baru.

### 3. Kompatibilitas master survei

- Parser tidak lagi hanya mengandalkan nama sheet `Master_Data_Gabungan`; parser mencari header master pada sheet dengan nama lain dan mendukung header yang berada beberapa baris di bawah judul.
- `ID_Master` tetap direkomendasikan, tetapi tidak wajib. Jika tidak tersedia, ID baris stabil `M-ROW-xxxxx` dibuat.
- Alias header umum untuk ID, lokasi, kecamatan, kota/kabupaten, moda pergi, moda transit, energi, dan frekuensi ditambahkan.
- Jika moda lanjutan berada di kolom pilihan 2–5 terpisah, parser menggabungkannya berdasarkan urutan pilihan.
- Kolom PII umum (nama, email, NIM/NIK, nomor telepon, timestamp) dibuang dari salinan internal dan export.
- Upload master baru sekarang diperlakukan sebagai dataset baru: mapping, ID rute, hasil rute, log, dan checkpoint survei sebelumnya tidak dicampur ke survei baru. Cache yang cocok masih dapat dipakai berdasarkan kunci query/rute yang sama.
- Ditambahkan `MASTER_DATA_IMPORT_GUIDE.md` dan template `public/templates/Template_Master_Survei_Transportasi_Trisakti.xlsx`.

### 4. Perkiraan penyelesaian lokasi tidak spesifik pada workbook ini

Dari 23 baris yang diberi status lokasi tidak spesifik, source workbook masih memiliki beberapa jawaban mentah yang dapat dinormalisasi menjadi wilayah/tempat spesifik (contohnya Purwakarta, Cirebon, Karawang, Jayapura, kecamatan Bobotsari–Kabupaten Purbalingga, dan area Bandara Soekarno-Hatta). Dengan aturan parser yang baru, sekitar 10 dari 23 baris tersebut memiliki konteks yang cukup dari kolom kota/kecamatan atau teks asal yang dapat dikenali. Sekitar 13 baris yang masih hanya berupa jawaban generik/terlalu luas tetap ditandai review.

Ini adalah usulan proksi untuk analisis jaringan, bukan klaim bahwa titik proksi adalah alamat rumah aktual. Semua hasil proksi harus tetap memiliki label dan alasan di workbook audit.

## Pengujian

- Pemeriksaan sintaks TypeScript/TSX menggunakan TypeScript transpile: **PASS — 33 file diperiksa, 0 syntax error**.
- `npm install --ignore-scripts --no-audit --no-fund`: **timeout** saat mengambil dependency.
- `npm install --offline`: **gagal** karena dependency (termasuk `@google/genai`) tidak tersedia pada cache lokal.
- `npm run typecheck`: **dicoba, gagal sebelum pemeriksaan source** karena `node_modules` belum terpasang (`TS2688: Cannot find type definition file for 'vite/client'`).
- `npm test`: **BELUM DAPAT DIJALANKAN** karena paket `tsx`/dependency project belum terpasang.
- `npm run build`: **dicoba, gagal sebelum build** karena executable `vite` tidak tersedia (`sh: vite: not found`).

Test tambahan sudah ditulis untuk:
- import master dengan nama sheet/header non-standar;
- ID responden fallback;
- baris lokasi tanpa konteks tidak masuk antrean routing;
- pencocokan `Kota/Kab.` yang ambigu;
- konfigurasi API key satu slot dan pause untuk refill.

Test tersebut belum dapat dieksekusi karena dependency belum berhasil dipasang. Jangan menganggap patch sudah lulus build produksi sebelum menjalankan ulang tiga perintah validasi di lingkungan yang memiliki dependency.

## Langkah setelah membuka project di AI Studio

1. Import ZIP hasil patch.
2. Pastikan panel Environment Variables hanya meminta `VITE_GOOGLE_MAPS_API_KEY`.
3. Jika panel AI Studio masih menyimpan secret lama, hapus manual entri lama dari pengaturan AI Studio setelah memastikan tidak ada referensi aktif. Source code tidak dapat menghapus secret yang disimpan di pengaturan akun/project.
4. Upload master workbook terbaru dan periksa preview jumlah responden/rute.
5. Jalankan verifikasi titik asal dan Tes 3 Rute terlebih dahulu sebelum batch penuh.
6. Setelah itu jalankan `npm install`, `npm run typecheck`, `npm test`, dan `npm run build` di AI Studio. Perbaiki setiap error yang muncul sebelum publikasi.
