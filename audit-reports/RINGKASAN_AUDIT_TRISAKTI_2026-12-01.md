# Ringkasan Audit Trisakti Route Lab — 1 Desember 2026 (Command Patch Full v1.0)

## 1. Sumber Data yang Tersedia di Workspace

Audit pada build **v1.0 (1 Desember 2026)** dijalankan langsung terhadap dataset 5 CSV canonical di `public/assets/aistudio/`:

- `DAFTAR_RUTE_5d8a32d5.csv` (**485** kelompok rute)
- `MAPPING_RESPONDEN_884f4f57.csv` (**793** responden terpetakan)
- `LOKASI_PERLU_REVIEW_2f1b3424.csv` (**203** catatan lokasi perlu review)
- `PETUNJUK_368487e1.csv` (**16** baris dokumentasi)
- `RINGKASAN_53217883.csv` (**12** baris ringkasan)

> **Catatan Transparansi File Eksternal:** File Excel mentah (`Master_Data_Gabungan`) dan file Full Backup JSON historis (`*-2026-11-30*.json`) tidak tersimpan di dalam workspace ini, sehingga angka baseline live dihitung dari dataset 5 CSV canonical serta skenario regresi penuh (termasuk kasus `R0083 / M-197`, Cawang `16 km`, dan migrasi backup `163 BERHASIL`) pada suite uji `src/utils/routingLogic.test.ts` (29 test) dan `src/utils/multiLegRouting.test.ts` (5 test). Untuk file `Master_Data_Gabungan` milik operator, importer langsung (`parseMasterDataGabunganWorkbook`) siap menerima `.xlsx` secara lokal dengan stripping PII otomatis.

---

## 2. Metrik Terukur Dataset 5 CSV (485 Rute / 793 Responden)

| Metrik | Jumlah | Keterangan |
|---|---:|---|
| Total Kelompok Rute | **485** | 100% cocok dengan `DAFTAR_RUTE` |
| Total Responden | **793** | 100% terpetakan ke `ID_Rute` |
| Catatan Review Awal | **203** | Terisolasi dari hitungan kelompok rute |
| Moda Pergi Valid (`modeMapping.isValid`) | **473** | Diubah dari outbound-only mode parser kanonis |
| Moda Generik / Tidak Spesifik | **12** | Disengaja tetap `PERLU_REVIEW` (lihat daftar di §3) |
| Rute Multimoda dengan `>1` Segmen Berurutan | **247** | Termasuk akses jalan kaki + 1 angkutan transit |
| Rute Wajib Split Per-Segmen (`requiresPerSegmentRouting`) | **231** | Dirutekan otomatis per segmen via `executeAutomatedMultimodalRoute` |
| Siap Proses Otomatis (`BELUM_DIPROSES`) | **452** | Seluruhnya siap verifikasi origin otomatis (termasuk proksi kota) |
| Tertahan Review (`PERLU_REVIEW`) | **33** | **23** konteks geografis tidak jelas (`"Rumah"`, dll.) + **10** moda generik berlokasi valid |
| Konflik `Moda_Utama` vs Detail Pergi | **0** | Diperiksa otomatis & dilindungi mekanisme flag `CONFLICT` |
| Kode Koridor Tidak Dikenal (`UNKNOWN_ROUTE_CODE`) | **0** | Terverifikasi terhadap `src/utils/transitRegistry.ts` |

---

## 3. Daftar 12 Moda Generik / Ambigu yang Disengaja Tetap `PERLU_REVIEW`

Sistem **tidak menebak** moda apabila responden hanya mengisi kategori payung tanpa jenis kendaraan spesifik:

- `R0015` — `Kendaraan Pribadi`
- `R0021`, `R0152`, `R0157`, `R0159`, `R0465` — `Ride-Hailing / Taksi / Bajaj`
- `R0084`, `R0340` — `Angkutan Umum`
- `R0150` — `Transportasi Umum Massal`
- `R0306` — `Kendaraan Pribadi, Angkutan Umum, Ride-hailing/Transportasi Online (Ojol/Taksol langsung dari rumah ke kampus)`
- `R0395` — `Kendaraan Pribadi, Ride-hailing/Transportasi Online (Ojol/Taksol langsung dari rumah ke kampus)`
- `R0397` — `Kendaraan Pribadi, Angkutan Umum, Mikrotrans / Jaklingko / Angkot Reguler, Ride-hailing/Transportasi Online (Ojol/Taksol langsung dari rumah ke kampus)`

*(2 dari 12 rute di atas juga tidak memiliki konteks lokasi jelas, sehingga total `PERLU_REVIEW` gabungan berjumlah **33** rute: 23 tanpa konteks lokasi + 10 berlokasi valid tetapi bermoda generik.)*

---

## 4. Perbaikan Akar Masalah (Command Patch Full v1.0)

1. **Outbound-Only & Determinasi Moda Kanonis (`src/utils/modeMapper.ts`)**:
   - Kolom pulang (`Moda_Detail_Pulang_1`) disimpan read-only di `surveyModeRaw` dan **tidak pernah** memengaruhi pemilihan rute berangkat.
   - `Moda_Utama` generik tidak menimpa detail pergi eksplisit; mobil BBM/EV eksplisit tetap `DRIVE`. Konflik antarkolom ditandai `CONFLICT` tanpa memodifikasi jawaban survei asli.
2. **Registri Transit Terpusat & Validasi Kendaraan API (`src/utils/transitRegistry.ts`)**:
   - Mendukung KRL, MRT, LRT Jakarta & Jabodebek, TransJakarta (`3F`, `10H`, serta `9` hanya pada konteks kode rute agar nomor bukan rute tidak salah cocok), Mikrotrans/JakLingko (`JAK30`), dan Angkot (`M08`).
   - Kode koridor tak dikenal ditandai `UNKNOWN_ROUTE_CODE`.
   - Jika API mengembalikan tipe kendaraan tidak sesuai (mis. permintaan KRL dibalas `BUS` seperti **Arnes Shuttle** pada kasus historis **R0083 / M-197**), sistem menandai `MODE_MISMATCH` dan **tidak pernah** meloloskan status sebagai `BERHASIL`.
   - Faktor emisi tidak pernah dikarang: menggunakan `ZERO_OPERATIONAL_EMISSION` (`0`) untuk `JALAN_KAKI`/`SEPEDA` dan `FAKTOR_EMISI_BELUM_TERSEDIA` untuk moda bermotor/transit.
3. **Otomatisasi Multimoda & Validasi Last-Mile (`src/services/googleMapsService.ts`, `src/utils/routeEngine.ts`, `src/utils/multiLegService.ts`)**:
   - Pola multimoda (seperti `Jalan Kaki -> KRL`, `KRL -> Ojol`, `MRT -> TransJakarta 3F`) dijalankan berurutan per segmen (`executeAutomatedMultimodalRoute`) dengan fallback stasiun-ke-stasiun KRL (`executeKrlStationFallback`) jika API gagal menemukan rute end-to-end.
   - Validasi jarak last-mile ke Universitas Trisakti Kampus A menggunakan ambang **`3.0 km`**: stasiun turun ~16 km seperti **Cawang** otomatis ditolak (`TOO_FAR_FOR_LAST_MILE`), sementara **Grogol** (~1.4 km) diterima (`VALID_LAST_MILE`). Egress bermotor eksplisit (mis. Ojek Online 5 km setelah KRL) kini divalidasi sebagai `NETWORK_PROXY` (`VALID_LAST_MILE`) dan tidak keliru diperlakukan sebagai jalan kaki.
4. **Legacy Audit Otomatis (`auditLegacyRouteResult`, `migrateRoutesForAutomaticModeRouting`)**:
   - Hasil `BERHASIL` lama yang keliru (contoh `R0083 / M-197`: KRL diisi Arnes Shuttle BUS, atau rute multimoda yang dulu dipaksa 1 moda representatif, atau last-mile > 3 km) diarsipkan utuh pada `route.legacyAudit` dan dikembalikan ke antrean `BELUM_DIPROSES` (`action: 'RECOMPUTE'`). Rute single-mode valid (contoh `DRIVE` atau `TransJakarta 3F` terverifikasi) tetap `PRESERVE`.
5. **Resolusi Lokasi Proksi Otomatis Tanpa Koordinat Palsu**:
   - Pencarian kota/kabupaten dan kecamatan otomatis memilih kandidat kantor pemerintahan resmi terdekat ke Kampus A (dengan pembedaan ketat `Kota` vs `Kabupaten`, mis. `Kota Bekasi` vs `Kabupaten Bekasi`), menghilangkan hambatan antrean `MENUNGGU_PERSETUJUAN_KOTA` satu per satu.
   - Lokasi tanpa konteks geografis (contoh `"Rumah"`) diblokir ketat sebagai `UNRESOLVED_NO_GEO_CONTEXT` / `DILEWATI_KLARIFIKASI` dan tidak pernah menghasilkan koordinat palsu.
6. **Importer `Master_Data_Gabungan` Bebas PII & Ekspor 8 Sheet (`src/utils/excelService.ts`)**:
   - Strip otomatis seluruh kolom PII (`Nama_Responden`, `Email_Responden`, `NIM_NIK`, `No_HP`, dll.), mempertahankan `ID_Rute` lama bila `ID_Master` sudah terpetakan (`allocatedRouteIds` vs `reservedPreferredIds`), serta mengekspor **8 sheet** (`HASIL_RUTE`, `DETAIL_SEGMEN`, `MULTI_LEG_SEGMEN`, `MAPPING_RESPONDEN`, `AUDIT_MODA`, `RINGKASAN_MODA`, `PERLU_REVIEW`, `LOG_PROSES`) dengan nol PII.
7. **Multi-Slot API Key Manager & Checkpoint Auto-Resume (`src/services/apiKeyManager.ts`)**:
   - Mendukung rotasi slot lintas Cloud Project ID secara otomatis hanya pada error `QUOTA` / `AUTH` (memblokir rotasi dalam project yang sama `SAME_PROJECT_BLOCKED`, dan tidak merotasi pada `NO_ROUTE` / `INVALID_REQUEST`), menjaga key selalu tersensor di UI/ekspor, serta menyimpan `BatchExecutionCheckpoint` di `sessionStorage`.

---

## 5. Verifikasi Teknis & Pengujian Browser

- `npm run typecheck`: **PASS** (0 error)
- `npm run lint`: **PASS** (0 error)
- `npm test` (`src/utils/routingLogic.test.ts`): **29/29 PASS** (termasuk Section P.1–P.30)
- `npx tsx --test src/utils/multiLegRouting.test.ts`: **5/5 PASS**
- `npm run build`: **PASS** (`dist/` production bundle built)
- Live browser check (Headless Chromium pada `http://localhost:3000`): Memuat 5 CSV (`485` kelompok rute, `793` responden, `452 BELUM_DIPROSES`, `33 PERLU_REVIEW`), filter multimoda (`231` rute), inspeksi panel detail segmen & `UNRESOLVED_NO_GEO_CONTEXT` (`R0003`), serta verifikasi `ApiMigrationCenter` tanpa raw API key (`0` console error / `0` warning).
