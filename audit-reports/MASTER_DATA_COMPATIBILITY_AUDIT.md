# Audit kompatibilitas master survei terbaru

File yang diperiksa: `Master_Data_Survei_Transportasi_Trisakti(9).xlsx`
Sheet master: `Master_Data_Gabungan`

## Struktur workbook

- 2 sheet: `Ringkasan_Audit` dan `Master_Data_Gabungan`.
- 793 baris responden pada sheet master.
- 55 kolom pada sheet master.
- `ID_Master` tersedia pada seluruh 793 baris.
- Nama, email, NIM/NIK, dan timestamp tidak diperlukan oleh routing; importer membuang kolom PII umum dari salinan internal dan export.

## Status lokasi dari file sumber

| Status sumber | Responden |
|---|---:|
| Lengkap (Kecamatan & Kota/Kab) | 533 |
| Hanya Kota/Kabupaten | 180 |
| Lengkap (Dipetakan dari Kelurahan/Kawasan) | 57 |
| Tidak Spesifik / Perlu Klarifikasi | 23 |
| **Total** | **793** |

## Kompatibilitas setelah patch

- 180 responden yang hanya memiliki kota/kabupaten sekarang dapat masuk verifikasi proksi otomatis. Filter status lama sebelumnya melewatkan `MENUNGGU_PERSETUJUAN_KOTA` walaupun rute sudah masuk antrean verifikasi.
- Label ambigu `Kota/Kab.` tidak lagi dipaksa menjadi kota atau kabupaten.
- Dari 23 baris berstatus lokasi tidak spesifik, sekitar 10 memiliki petunjuk terstruktur atau teks asal yang cukup untuk dicoba sebagai proksi wilayah/tempat. Sisanya tetap `PERLU_REVIEW` agar tidak dibuatkan koordinat fiktif.
- Baris yang tidak dapat diselesaikan tidak menghentikan antrean rute lainnya.

## Catatan metodologis

Titik yang dipilih dari kota/kabupaten, kecamatan, atau nama wilayah mentah adalah titik proksi jaringan, bukan alamat rumah responden. Aplikasi harus mempertahankan label proksi, query sumber, kandidat, dan alasan pemilihan pada detail audit/export. Pengguna penelitian tetap perlu menilai apakah resolusi proksi tersebut dapat diterima sebagai representasi spasial dalam skripsi.
