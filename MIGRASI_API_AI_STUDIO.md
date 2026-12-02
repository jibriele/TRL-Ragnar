# Konfigurasi Google Maps API Key — Trisakti Route Lab

Aplikasi menggunakan **satu API key aktif**. Tidak ada slot key 2–5 dan tidak
memerlukan Project ID sebagai environment variable.

## Setup awal AI Studio

1. Buka pengaturan Environment Variables / Secrets pada project AI Studio.
2. Tambahkan hanya:
   - `VITE_GOOGLE_MAPS_API_KEY`
3. Isi dengan Google Maps Platform API key.
4. Pastikan project Google Cloud memiliki billing aktif dan API berikut aktif:
   - Maps JavaScript API
   - Places API (New)
   - Routes API
5. Batasi key melalui HTTP referrer restrictions dan API restrictions.
6. Restart preview/dev server setelah mengubah environment variable.

## Jika kuota atau autentikasi gagal

Aplikasi akan:
1. Menghentikan batch.
2. Menyimpan checkpoint dan hasil yang sudah valid.
3. Menampilkan satu textbox untuk API key pengganti.
4. Memuat ulang Google Maps SDK setelah key disimpan.
5. Melanjutkan antrean dari checkpoint, tanpa menghitung ulang rute yang sudah
   berhasil dan tervalidasi.

Key pengganti disimpan sementara pada `sessionStorage` tab yang sedang aktif.
Key tidak diekspor ke backup JSON, Excel, URL, atau log.

**Penting:** mengganti key pada Google Cloud Project yang sama tidak menambah
kuota project. Jika kuota project benar-benar habis, gunakan key dari project
lain yang memiliki billing dan API yang sesuai. Aplikasi tidak membuat project,
mengaktifkan billing, atau menerbitkan key baru secara otomatis.

## Jika panel AI Studio masih meminta nama variabel lama

Source code sekarang hanya membutuhkan `VITE_GOOGLE_MAPS_API_KEY`. Jika AI Studio
masih menampilkan secret lama, hapus entri lama secara manual dari pengaturan
Environment Variables setelah memastikan tidak ada layanan eksternal yang
masih menggunakannya. Entri lama yang sudah tidak digunakan:
- `GOOGLE_MAPS_API_KEY`
- `GOOGLE_CLOUD_PROJECT_ID`
- `VITE_GOOGLE_CLOUD_PROJECT_ID`
- `VITE_GOOGLE_MAPS_API_KEY_2` dan seterusnya
- `VITE_GOOGLE_CLOUD_PROJECT_ID_2` dan seterusnya

Jangan menghapus `VITE_GOOGLE_MAPS_API_KEY` yang aktif.
