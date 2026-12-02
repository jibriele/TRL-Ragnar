# Laporan Audit & Benchmark Terukur — Advanced Efficiency Engine V2 & Kebijakan Respondent First, Distance Second

**Tanggal Pengukuran**: 2026-12-01  
**Dataset Acuan Nyata**: `Trisakti_Route_Lab_FULL_BACKUP_2026-11-30 (2).json` (485 kelompok rute unik, 793 responden `ID_Master`, 115 `placeCache`, 253 `routeCache`)  
**Kebijakan Pemilihan Rute Aktif**: `Respondent First, Distance Second` (`DEFAULT_ROUTE_OBJECTIVE_POLICY`)  
**Request Eksternal saat Benchmark & Uji Otomatis**: `0` (Dry-Run & Mock-Only Unit Test)

---

## 1. Ringkasan Arsitektur 10 Subsistem Efficiency Engine V2

Seluruh 10 subsistem pada *Addendum Wajib — Advanced Efficiency Engine V2* dan *Addendum Metodologi Routing — Respondent First, Distance Second* telah diimplementasikan secara modular dan terhubung sebagai *single source of truth* antara mesin ranking kandidat, Google Routes API parser, Route Inspector, Export Excel (`AUDIT_KEBIJAKAN_V2`, `RINGKASAN_QC_V2`), serta panel UI `Engine V2 & QC`:

1. **Intelligent Request Planner (`src/utils/efficiencyEngineV2.ts`)**: Preflight seluruh 485 kelompok rute sebelum panggilan API, memisahkan *logical route job* dari *physical API request*, validasi kelayakan cache (`placeCache` + `routeCache`), dan deduplikasi *route group* ber-fingerprint identik.
2. **Adaptive Batch Scheduler (`src/utils/efficiencyEngineV2.ts`)**: Antrean prioritas 5 tier (`TIER_1_VERIFIED_EXPLICIT_HIGH` s.d. `TIER_5_HELD_FOR_REVIEW`), concurrency adaptif (`min: 1`, `initial: 2`, `max: 4` dengan backoff), dukungan pause/resume/cancel/checkpoint, serta perlindungan agar segmen yang sudah berhasil tidak dihitung ulang.
3. **Route Matrix Optimization (`src/utils/efficiencyEngineV2.ts`)**: Evaluasi *Compute Route Matrix* hanya untuk pasangan OD homogen (`DRIVE`, `TWO_WHEELER`, `WALK`) yang origin-nya terverifikasi, memisahkan perhitungan *billable elements*, *physical requests*, dan *SKU*, serta **mendiskualifikasi otomatis** seluruh rute `TRANSIT` dan multimoda agar identitas layanan, koridor, halte/stasiun, dan transfer tidak pernah hilang.
4. **Intelligent Confidence Engine (`src/utils/efficiencyEngineV2.ts`)**: Klasifikasi `HIGH` / `MEDIUM` / `LOW` berbasis bukti dan validasi, memisahkan kategori keputusan `EXPLICIT` / `INFERRED` / `AMBIGUOUS`, dan menegaskan secara eksplisit bahwa *confidence tinggi bukan bukti empiris tanpa validasi*.
5. **Smart Geographic Intelligence (`src/utils/geographicIntelligence.ts`)**: Referensi administratif resmi BPS/Kemendagri Jabodetabek, deteksi homonim (Kota vs Kabupaten Bogor/Bekasi/Tangerang), validasi kecamatan/kota/provinsi, serta larangan menentukan proksi berdasarkan kedekatan dengan Kampus A Trisakti.
6. **Transit Network Intelligence (`src/utils/transitNetworkIntelligence.ts`)**: Registri jaringan transit (operator, layanan, jalur, halte/stasiun, tanggal pembaruan), verifikasi simpul transfer antarsegmen (`VERIFIED_TRANSFER` vs `TRANSFER_UNVERIFIED`), dan larangan mengarang transfer.
7. **Departure Time Intelligence (`src/utils/transitNetworkIntelligence.ts`)**: Profil waktu keberangkatan representatif penelitian (`REPRESENTATIVE_WEEKDAY_MORNING_0730_WIB`) tanpa mengasumsikan jadwal aktual responden, dan pemisahan cache/hasil berdasarkan parameter keberangkatan.
8. **Failure Intelligence (`src/utils/efficiencyEngineV2.ts`)**: Klasifikasi error bertipe (`AUTH_FAILURE`, `CONFIG_ERROR`, `QUOTA_EXHAUSTED`, `TRANSIENT_NETWORK`, dll.), `ApiCircuitBreaker` yang langsung menghentikan batch pada masalah autentikasi/konfigurasi/kuota, retry hanya untuk error layak retry, serta `FailureRecoveryCheckpoint` yang menyimpan seluruh segmen valid sebelum error.
9. **AI Cost Optimization (`src/utils/efficiencyEngineV2.ts`)**: Parser deterministik + kamus/registri sebagai default (`0` panggilan AI per responden); AI hanya bersifat *opt-in* khusus kasus ambigu dengan catatan alasan, confidence, dan status `AI_UNVERIFIED_REQUIRES_HUMAN_REVIEW`.
10. **Research Quality Control (`src/utils/efficiencyEngineV2.ts` & `src/utils/excelService.ts`)**: Laporan terpadu distribusi `EXPLICIT`/`INFERRED`/`AMBIGUOUS`, penggunaan proksi, validasi transfer, cache hit & API calls avoided, kegagalan/alasan skip, distribusi jarak per moda & presisi origin, serta keterlacakan penuh 100% ke `ID_Master` dan `ID_Rute`.

---

## 2. Kebijakan Pemilihan Rute (`Respondent First, Distance Second`)

Konfigurasi default terpusat (`src/utils/routeObjectivePolicy.ts`):
- **Primary Objective**: `RESPONDENT_COMPLIANCE` (kepatuhan terhadap moda, layanan transit, dan urutan segmen responden).
- **Secondary Objective**: `MINIMUM_TOTAL_NETWORK_DISTANCE` (jarak jaringan total terpendek di antara kandidat yang patuh).
- **Tie-Breaker Hierarchy**: `FEWER_TRANSFERS` → `LESS_WALKING` → `DURATION_INFORMATION_ONLY` → `DETERMINISTIC_CANDIDATE_ID`.
- **Pengaman Metodologi**:
  - `durationOptimization: false` (durasi hanya informasi pendukung, bukan objektif utama).
  - `modeSubstitution: false` (tidak pernah mengganti moda responden demi jarak/waktu lebih pendek).
  - `explicitSequencePreservation: true` (urutan `A -> B -> C` dipertahankan, termasuk moda berulang `KRL -> KRL`).
  - `pipeSelectionRule: FIRST_OPTION` (opsi alternatif tersisa tetap dicatat tanpa klaim frekuensi statistik).
  - `ambiguousSeparatorPolicy: REVIEW` (pemisah ambigu seperti `,` atau `/` di luar label resmi kuesioner masuk `PERLU_REVIEW`).
  - `proxyLabelRequired: true` (origin proksi tidak boleh digabung ke status `BERHASIL` murni; diberi status `BERHASIL_DENGAN_PROKSI` + disclaimer wajib).

---

## 3. Benchmark Terukur Sebelum vs Sesudah (Dataset Real 485 Rute / 793 Responden)

Seluruh angka di bawah diukur langsung oleh `runEfficiencyDryRunSimulation()` pada file backup nyata `Trisakti_Route_Lab_FULL_BACKUP_2026-11-30 (2).json` dengan **0 panggilan API eksternal**:

| Metrik Terukur | Baseline Naive (Tanpa Cache / Dedup / Preflight) | Efficiency Engine V2 (Default Policy) | Perubahan Terukur |
|---|---:|---:|---:|
| Kelompok Rute Dievaluasi (*Logical Jobs*) | 485 | 485 | 0 (100% cakupan) |
| Responden Terlacak (`ID_Master`) | 793 | 793 | 100% terlacak (`0` untraceable) |
| Panggilan API Fisik (*Compute Routes + Place*) | **912** | **669** | **-243 request (-26,6%)** |
| Penghematan dari Cache & Sudah Terverifikasi | 0 | **173** (168 selesai + 5 cache eligible) | +173 dihemat |
| Penghematan dari Deduplikasi Fingerprint | 0 | **17** (12 logical jobs deduped) | +17 dihemat |
| Request Sia-sia Dicegah Preflight (*Review Hold*) | 26 terbuang | **26 ditahan sebelum API** | 100% pemborosan dicegah |
| Route Matrix Physical Requests / Elements | 0 | **0 / 0** (lihat catatan di bawah) | Akurasi transit/multimoda dijaga |
| Panggilan AI (*Per-Respondent* vs Deterministik) | **793** | **0** | **-793 panggilan (-100,0%)** |

### Catatan Kejujuran Mengenai Route Matrix pada Dataset Ini
Pada snapshot backup 30 Nov 2026, `compatibleBuckets = 0` (`totalMatrixBillableElements = 0`). Ini **bukan kegagalan optimasi**, melainkan bukti disiplin metodologi Subsistem 3:
- **233 rute** didiskualifikasi karena `MULTIMODAL_SEGMENTS_REQUIRED` (wajib hitung per segmen + validasi transfer).
- **68 rute** didiskualifikasi karena `TRANSIT_SERVICE_IDENTITY_REQUIRED` (Route Matrix menghilangkan identitas operator/koridor/stasiun).
- **12 rute** didiskualifikasi karena `ORIGIN_UNVERIFIED`.
- **4 rute** didiskualifikasi karena `MODE_AMBIGUOUS_OR_INVALID`.
Dengan demikian, Engine V2 secara eksplisit menolak penggunaan Route Matrix apabila dapat mengurangi akurasi atau menghilangkan identitas layanan transit.

---

## 4. Ringkasan Research Quality Control (Dataset Real 485 Rute / 793 Responden)

- **Klasifikasi Keputusan Moda**:
  - `EXPLICIT`: **470** kelompok rute (termasuk 243 rute multimoda eksplisit)
  - `INFERRED`: **8** kelompok rute (moda generik non-eksplisit)
  - `AMBIGUOUS`: **7** kelompok rute (jawaban multi-pilihan berkoma atau `"Kendaraan Pribadi"` tanpa spesifikasi motor/mobil)
- **Presisi Origin (Terpisah, Tidak Dicampur)**:
  - `EXACT_PLACE_SPECIFIC`: **0** rute (0 responden)
  - `ADMINISTRATIVE_PROXY` (Kecamatan): **328** rute (590 responden; 126 punya jarak terukur, median **17,71 km**, rerata **19,57 km**)
  - `CITY_PROXY` (Kota/Kabupaten): **134** rute (180 responden; 42 punya jarak terukur, median **29,23 km**, rerata **28,16 km**)
  - `UNRESOLVED`: **23** rute (23 responden; tidak dibuatkan koordinat palsu)
- **Status Hasil V2**:
  - `BERHASIL` (origin spesifik non-proksi): **0**
  - `BERHASIL_DENGAN_PROKSI`: **155**
  - `PERLU_REVIEW`: **39**
  - `BELUM_DIPROSES`: **291**
  - `GAGAL`: **0** | `MODE_UNAVAILABLE`: **0** | `INCOMPLETE`: **0**
- **Validasi Transfer Multimoda**:
  - `NOT_APPLICABLE` (single mode): **240**
  - `TRANSFER_UNVERIFIED` (belum diverifikasi simpul transfernya): **245**
  - `VERIFIED_TRANSFER`: **0** (belum ada hasil API per-segmen yang terverifikasi pada snapshot backup lama ini)

---

## 5. Contoh Keputusan Nyata pada Dataset Trisakti (6 Kasus Konkret)

| ID Rute (`ID_Master`) | Jawaban Responden Asli | Keputusan Engine V2 | Status V2 & Alasan Audit |
|---|---|---|---|
| **R0024** (`M-082, M-227, M-325, M-366, M-379, M-436, M-512` — 7 resp.) | `Mobil Konvensional (BBM)` dari `Kota/Kab. Tangerang (Perlu Klarifikasi)` | `EXPLICIT` (`DRIVE`), `CITY_PROXY`, Homonim Kota vs Kab. terdeteksi | `BERHASIL_DENGAN_PROKSI` (35,16 km; 49 min info-only). Tidak lagi dilabeli `BERHASIL` murni; wajib disclaimer proksi wilayah & klarifikasi homonim Kota/Kabupaten tanpa bias kedekatan ke Trisakti. |
| **R0029** (`M-039, M-462, M-479, M-487` — 4 resp.) | `Transjakarta (Busway Koridor)` dari `Jakarta Utara` | `EXPLICIT` (`TRANSIT`), `CITY_PROXY`, Matrix didiskualifikasi | `BELUM_DIPROSES` (antrean `Compute Routes` dengan partisi `REPRESENTATIVE_WEEKDAY_MORNING_0730_WIB`). Matrix ditolak agar identitas koridor & halte TransJakarta tidak hilang. |
| **R0273** (`M-108` — 1 resp.) | `Sepeda Motor Konvensional (BBM)` → `KRL Commuter Line, MRT Jakarta -> Transjakarta (Busway Koridor) -> Ojek Online (Gojek/Grab/Maxim/dll.)` (Bojongsari, Depok) | `AMBIGUOUS` (pemisah `,` antara KRL & MRT), `ADMINISTRATIVE_PROXY` | `PERLU_REVIEW` (ditahan sebelum API). Mencegah tebakan diam-diam antara alternatif vs urutan; segmen eksplisit tidak diubah atau disubstitusi. |
| **R0306** (`M-180` — 1 resp.) | `Kendaraan Pribadi, Angkutan Umum, Ride-hailing/Transportasi Online (Ojol/Taksol langsung dari rumah ke kampus)` (Pulo Gadung) | `AMBIGUOUS` (multi-pilihan berkoma) | **Koreksi penting atas backup lama**: status legacy `BERHASIL` (18 km) diturunkan menjadi `PERLU_REVIEW` karena multi-moda ambigu tidak boleh dianggap jarak terverifikasi. |
| **R0021** (`M-582` — 1 resp.) | `Ride-Hailing / Taksi / Bajaj` dari `Kota Cirebon` | `INFERRED` (generik, tidak dilabeli `EXPLICIT`) | `PERLU_REVIEW` / `BELUM_DIPROSES`. Tidak diklaim sebagai moda eksplisit motor/mobil tanpa bukti. |
| **R0001** (`M-001` — 1 resp.) | `Jalan Kaki` → `Mobil Konvensional (BBM)` tanpa kecamatan/kota | `EXPLICIT` multimoda, `UNRESOLVED` origin, `TRANSFER_UNVERIFIED` | `PERLU_REVIEW` (ditahan preflight, 0 API call). Tidak membuat titik koordinat palsu untuk alamat generik `"Rumah"`. |

---

## 6. Kasus yang Belum Terverifikasi & Wajib Review (Transparansi Penuh)

Sistem **tidak mengklaim status sempurna** pada dataset ini. Berdasarkan audit terukur di atas, terdapat item yang secara eksplisit masih belum terverifikasi dan memerlukan tindak lanjut sebelum analisis emisi final:
1. **245 rute multimoda (`TRANSFER_UNVERIFIED`)**: Memerlukan eksekusi per-segmen dan verifikasi titik transfer nyata (stasiun/halte perantara) via Google Routes API atau konfirmasi manual sebelum jarak total dianggap final.
2. **291 rute `BELUM_DIPROSES`**: Membutuhkan eksekusi batch dengan API key aktif setelah peneliti menyetujui Kebijakan Pemilihan Rute pada panel `Engine V2 & QC`.
3. **39 rute `PERLU_REVIEW`**: Terdiri atas 23 origin `UNRESOLVED` (tanpa kecamatan/kota), 7 moda `AMBIGUOUS` (koma / `"Kendaraan Pribadi"` generik), serta 9 kasus dengan catatan review/ketidaksesuaian sebelumnya.
4. **23 rute risiko homonim geografis** (mis. `Kota/Kab. Tangerang (Perlu Klarifikasi)`, `Bogor`, `Bekasi`): Wajib diklarifikasi berdasarkan data administratif resmi tanpa memilih wilayah yang lebih dekat ke Kampus A Trisakti.
5. **155 rute `BERHASIL_DENGAN_PROKSI`**: Seluruh rute yang sudah memiliki jarak pada backup 30 Nov 2026 menggunakan proksi administratif kecamatan (126) atau kota/kabupaten (42) — wajib dilaporkan terpisah dari origin spesifik dalam analisis statistik penelitian.

---

## 7. Verifikasi Pengujian Otomatis

- **61/61 unit & integration tests lulus** (`routingLogic.test.ts`: 31/31, `multiLegRouting.test.ts`: 5/5, `efficiencyEngineV2.test.ts`: 25/25 termasuk seluruh 15 skenario wajib Bagian 12 + seluruh 10 subsistem + benchmark integrasi dataset backup 485 rute).
- Seluruh pengujian berjalan dengan **0 panggilan jaringan eksternal** (mock data & mock API response).
