# Trisakti Route Lab — Master Distance Calculator

Aplikasi penelitian transportasi berbasis web untuk menghitung jarak perjalanan berangkat (*outbound*) dari file master survei responden menuju **Universitas Trisakti Kampus A** (`Jalan Kyai Tapa No. 1, Grogol, Jakarta Barat, Indonesia`) dengan metodologi **Respondent First, Distance Second**.

## Alur Kerja 3 Tahap

1. **Upload Master (`.xlsx`, `.xls`, `.csv`)** — Deteksi otomatis sheet master, baris header (baris 1–50), pemetaan kolom dengan tingkat kepercayaan & koreksi manual, deteksi kolom PII, dan pratinjau data asli tanpa mengubah nilai mentah (**0 API call**).
2. **Hitung Jarak (Preflight & Batch Otomatis)** — Deduplikasi pasangan asal + moda menjadi grup rute unik, estimasi permintaan API & elemen tertagih, kontrol **Mulai / Jeda / Lanjutkan / Batalkan**, penyimpanan otomatis per pekerjaan di **IndexedDB**, circuit breaker untuk error kuota/autentikasi, serta **Mode Simulasi Dry-Run (0 API Call)**.
3. **Hasil & Unduh Master (`.xlsx`)** — Ringkasan status transparan, inspeksi audit detail per responden/segmen, dan ekspor `Master_Hasil_Jarak_Trisakti.xlsx` (atau versi anonim tanpa kolom PII) dengan seluruh baris asli dipertahankan utuh.

## Metodologi Routing

- **Prioritas Utama (`RESPONDENT_COMPLIANCE`)**: Mematuhi moda dan layanan transit responden (membedakan KRL Commuter Line, MRT Jakarta, LRT Jakarta, LRT Jabodebek, TransJakarta, Mikrotrans, JakLingko, Angkot, dan Bus Umum). Tidak pernah mengganti moda secara diam-diam.
- **Prioritas Kedua (`MINIMUM_TOTAL_NETWORK_DISTANCE`)**: Memilih jarak jaringan terpendek di antara kandidat rute yang patuh moda (*bukan* durasi tercepat dan *tidak pernah* menggunakan fallback jarak garis lurus/Haversine).
- **Tata Bahasa Moda**:
  - `|` memilih opsi pertama sebagai representasi operasional dan mencatat alternatif lain tanpa klaim frekuensi statistik.
  - `->` / `→` / `⇒` mempertahankan urutan multimoda dan memverifikasi simpul transfer antar-segmen.
  - Separator ambigu (`,`, `;`, `+`, `&`, `/`, `dan` di luar label resmi), `Kendaraan Pribadi` tanpa rincian motor/mobil, dan `Bajaj` ditahan sebagai `PERLU_REVIEW`.
  - Kolom moda pulang (`Moda_Detail_Pulang_1`, dsb.) diabaikan dari routing pergi.

## Instalasi & Menjalankan Secara Lokal

```bash
npm install
cp .env.example .env
# Opsional: isi GOOGLE_MAPS_API_KEY di .env untuk mode live Google Maps Platform
npm run dev
```

Aplikasi berjalan di `http://localhost:3000`.

### Perintah Verifikasi

```bash
npm test        # 14 pengujian penerimaan, round-trip Excel, keamanan, dan performa (0 real API calls)
npm run lint    # Pemeriksaan TypeScript strict (tsc --noEmit)
npm run build   # Build produksi Vite
```

## Dokumentasi Tambahan

- [Panduan Format Input Master](docs/INPUT_FORMAT_GUIDE.md)
- [Panduan Format Output & 17 Kolom Hasil](docs/OUTPUT_FORMAT_GUIDE.md)
- [Audit Sistem Lama & Batasan Metodologis](docs/LEGACY_AUDIT_AND_LIMITATIONS.md)
