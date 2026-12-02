# Panduan Format Input File Master

Trisakti Route Lab menerima file **Excel (`.xlsx`, `.xls`)** multi-sheet maupun **CSV (`.csv`)** UTF-8/BOM.

## Aturan Deteksi Otomatis

1. **Deteksi Sheet Master**: Sheet informasi seperti `PETUNJUK`, `RINGKASAN`, `README`, atau `CATATAN` diberi skor penalti otomatis agar tidak terpilih sebagai tabel responden. Jika terdapat lebih dari satu sheet kandidat data yang skornya berdekatan, dropdown pemilih sheet akan menampilkan peringatan agar peneliti mengonfirmasi sheet yang tepat.
2. **Deteksi Baris Header**: Aplikasi memindai baris 1 hingga 50 untuk menemukan baris header sebenarnya (aman jika terdapat judul laporan atau baris kosong di bagian atas sheet).
3. **Pemetaan Alias Kolom**:

| Peran Logis | Contoh Nama Kolom yang Dikenali Otomatis | Wajib? |
|---|---|---|
| ID Responden | `ID_Master`, `ID_Responden`, `No_Responden`, `Respondent_ID` | Opsional (otomatis `ROW-000001` jika kosong) |
| Lokasi Asal Mentah | `Lokasi_Asal_Mentah`, `Alamat_Asal`, `Domisili`, `Origin` | Ya (minimal 1 kolom geografis) |
| Kecamatan | `Kecamatan_Teridentifikasi`, `Kecamatan`, `Kec` | Disarankan |
| Kota / Kabupaten | `Kota_Kabupaten_Teridentifikasi`, `Kota_Kabupaten`, `Kota/Kab` | Disarankan |
| Moda Pergi Detail 1 | `Moda_Detail_Pergi_1`, `Moda_Pergi_1`, `Moda_Pergi` | Ya (atau Moda Utama) |
| Moda Transit Pergi | `Moda_Transit_Pergi_2_sd_5`, `Moda_Transit_Pergi`, `Moda_Pergi_2` | Opsional |
| Moda Utama Terstandar | `Moda_Utama_Terstandar`, `Moda_Utama`, `Jenis_Moda` | Opsional |
| Moda Pulang (Diabaikan) | `Moda_Detail_Pulang_1`, `Moda_Pulang_1`, `Return_Mode` | Diabaikan dari routing pergi |

## Tata Bahasa Moda yang Didukung

- **Pilihan Alternatif (`|`)**: Contoh `KRL | MRT` → `KRL` dipilih sebagai representasi operasional, `MRT` dicatat di audit tanpa klaim frekuensi.
- **Urutan Multimoda (`->`, `→`, `⇒`)**: Contoh `KRL -> TransJakarta -> Ojol (Gojek/Grab)` → dihitung berurutan 3 segmen dengan verifikasi simpul transfer. Tanda `/` di dalam tanda kurung seperti `(Gojek/Grab)` dilindungi agar tidak dianggap ambigu.
- **Ditahan ke `PERLU_REVIEW`**:
  - Separator ambigu di luar kurung/kamus resmi (`,`, `;`, `+`, `&`, `/`, `dan`), misalnya `KRL / TransJakarta`.
  - `Kendaraan Pribadi` tanpa rincian `Sepeda Motor` atau `Mobil`.
  - `Bajaj` atau `LRT` tanpa rincian `LRT Jakarta` vs `LRT Jabodebek`.

## Kualitas Lokasi Asal & Proteksi PII

- Nilai kosong atau placeholder generik seperti `Rumah`, `Kos`, `Kec`, `-` diblokir sebelum memanggil API (`DILEWATI`) agar tidak pernah menghasilkan koordinat palsu.
- Nama homonim seperti `Bogor`, `Bekasi`, atau `Tangerang` tanpa kejelasan `Kota` vs `Kabupaten` maupun nama kecamatan pembeda ditandai `PERLU_REVIEW` (tidak pernah memilih titik proksi berdasarkan kedekatan ke kampus).
- Kolom PII (`Nama`, `Email`, `NIM`, `NIK`, `No_HP`, `WhatsApp`) dideteksi otomatis, **tidak pernah** dikirim ke Google Maps API, dan dapat dihapus saat ekspor melalui Mode Anonim.
