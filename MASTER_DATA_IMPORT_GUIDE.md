# Panduan kompatibilitas master survei

Aplikasi mendeteksi sheet berdasarkan header, bukan hanya nama sheet. Nama yang
direkomendasikan: `Master_Data_Gabungan`.

## Kolom minimum
Satu sheet master harus memiliki:
- kolom lokasi asal (atau kolom Kecamatan/Kota/Kabupaten), dan
- minimal satu kolom moda perjalanan (Moda Utama atau Moda Pergi).

`ID_Master` disarankan tetapi tidak wajib. Jika tidak ada, aplikasi membuat ID
stabil berdasarkan nomor baris sumber (`M-ROW-00001`, dan seterusnya). Untuk
survei yang akan dipakai lintas versi, sebaiknya buat ID anonim permanen sendiri.

## Kolom yang didukung
- ID: `ID_Master`, `ID_Responden`, `Respondent_ID`, `Response_ID`, `ID`, `No`
- Lokasi: `Lokasi_Asal_Mentah`, `Lokasi_Asal`, `Asal`, `Alamat_Asal`,
  `Domisili`, `Tempat_Tinggal`, `Origin`, `Origin_Address`
- Kecamatan: `Kecamatan_Teridentifikasi`, `Kecamatan`, `Kecamatan_Asal`,
  `District`, `Subdistrict`
- Kota/kabupaten: `Kota_Kabupaten_Teridentifikasi`, `Kota_Kabupaten`,
  `Kota/Kabupaten`, `Kabupaten_Kota`, `Kota`, `Kabupaten`, `City`, `Regency`
- Moda utama: `Moda_Utama_Terstandar`, `Moda_Utama`, `Moda_Transportasi`,
  `Moda_Perjalanan`, `Mode`
- Moda pergi 1: `Moda_Detail_Pergi_1`, `Moda_Pergi`, `Outbound_Mode`,
  `Moda yang digunakan saat pergi (pilihan 1)`
- Moda lanjutan: `Moda_Transit_Pergi_2_sd_5`, `Moda_Transit_Pergi`, atau
  kolom pilihan moda pergi 2 sampai 5. Urutan dibaca menurut nomor pilihan.
- Energi: `Kategori_Energi_Kendaraan`, `Jenis_Bahan_Bakar`, `Fuel_Type`
- Frekuensi: `Frekuensi_Hari_Per_Minggu_Est`, `Frekuensi_Hari_Per_Minggu`

## Lokasi ambigu
- Jika hanya kota/kabupaten tersedia, aplikasi membuat query wilayah dan memilih
  kandidat yang cocok dengan wilayah serta paling dekat ke Kampus A.
- Label `Kota/Kab.` tidak dipaksa menjadi kota atau kabupaten; kedua kemungkinan
  dicocokkan.
- Lokasi mentah spesifik yang dikenali seperti nama kota/kabupaten atau
  landmark dapat dijadikan query proksi.
- Jawaban generik seperti `Rumah`, `Kos`, tanda strip, atau teks tanpa konteks
  geografis tetap `PERLU_REVIEW`; aplikasi tidak boleh mengarang koordinat.

## Privasi dan pergantian file
Jangan masukkan nama, email, NIM/NIK, nomor telepon, atau timestamp sebagai
atribut yang dibutuhkan aplikasi. Kolom PII umum dihapus dari salinan internal
dan ekspor. Upload master baru mengganti dataset aktif dan tidak mewarisi
ID_Rute atau hasil rute survei sebelumnya. Ekspor backup sebelum mengganti
dataset jika hasil lama masih dibutuhkan.


## Interpretasi pilihan moda dan perjalanan

- `A | B` berarti responden menggunakan A atau B pada kesempatan berbeda; aplikasi memilih A (pilihan pertama) sebagai moda yang paling sering digunakan.
- Koma, `+`, dan `&` pada satu kolom juga dianggap daftar alternatif, bukan perpindahan kendaraan.
- `A -> B -> C` atau `A → B → C` berarti satu perjalanan berurutan dan semua segmen dipertahankan.
- Jika hanya tertulis `Transportasi Umum Massal` / `Angkutan Umum`, sistem tidak mengarang operator. Asal pada koridor KRL Jabodetabek dapat diinferensikan sebagai KRL; di luar koridor tersebut Google Maps diminta memilih rute transit terbaik dari jenis layanan yang tersedia.
- Moda spesifik seperti KRL, MRT, LRT, TransJakarta, Mikrotrans/JakLingko, dan angkot tidak ditimpa oleh inferensi generik.

- `Kendaraan Pribadi` tanpa rincian mobil/motor dipetakan ke TWO_WHEELER sebagai asumsi teknis penelitian; kategori mentah tetap disimpan.
- `Ride-Hailing / Taksi / Bajaj` tanpa detail operator/jenis kendaraan memakai OJOL/TWO_WHEELER sebagai proksi default. Jika responden menulis taksi atau bajaj secara spesifik, pilihan spesifik tersebut yang dipakai.
