# Ringkasan Audit Trisakti Route Lab — 30 November 2026

## Baseline backup

| Metrik | Jumlah |
|---|---:|
| Kelompok rute | 485 |
| Responden | 793 |
| Hasil jarak tersimpan | 217 |
| Hasil dari Google Routes API | 159 |
| Hasil dari cache | 58 |
| Belum diproses | 28 |
| Perlu review | 240 |
| Gagal | 0 |
| Catatan review responden | 203 |

## Pembagian 240 kelompok PERLU_REVIEW

| Readiness | Jumlah |
|---|---:|
| Siap dicari dengan proksi kecamatan | 141 |
| Menunggu persetujuan titik kota/kabupaten | 76 |
| Lokasi asal perlu klarifikasi | 23 |

| Status titik asal | Jumlah |
|---|---:|
| Terverifikasi | 118 |
| Menunggu persetujuan kota | 53 |
| Belum diverifikasi | 46 |
| Dilewati karena klarifikasi | 23 |

Berdasarkan `decomposeMultimodalJourney` pada source code, 220 dari 240 kelompok review ditandai membutuhkan pemisahan segmen. Ini adalah klasifikasi awal aplikasi, bukan bukti bahwa semua titik perpindahan sudah diketahui.

## Moda kereta dan ojol

- 105 kelompok review menyebut KRL, MRT, LRT, kereta, atau KAI pada kolom moda.
- 52 kelompok review menyebut moda rel sekaligus ojol.
- Stasiun/halte perpindahan tidak boleh ditebak dari nama kota. Isikan berdasarkan jawaban survei atau konfirmasi responden/sumber yang dapat dipertanggungjawabkan.

## 81 hasil transit yang sudah tersimpan

Di antara 217 hasil berhasil, terdapat 81 hasil dengan `travelMode = TRANSIT`. Seluruh 81 hasil lama memiliki `transitDistanceMeters`, sehingga jarak transit terpisah dari akses jalan kaki sudah tersedia. Namun, backup lama belum menyimpan metadata verifikasi jenis kendaraan (`transitModeVerified`).

Tindakan yang disarankan: buka detail rute dan tautan Google Maps, cocokkan apakah moda aktualnya KRL/MRT/LRT/bus sesuai jawaban survei, lalu gunakan tombol konfirmasi transit. Jika `transitDistanceMeters` tersedia, proses ini tidak membutuhkan request Routes API baru.

## Hasil pemeriksaan integritas

- Tidak ditemukan ID rute duplikat.
- Tidak ditemukan ID master duplikat.
- Tidak ditemukan mapping responden yatim.
- Jumlah responden per kelompok cocok dengan mapping.
- Tidak ditemukan hasil BERHASIL tanpa jarak.
- Tidak ditemukan koordinat terpilih/cache yang tidak valid.
- Tidak ditemukan inkonsistensi multi-leg pada baseline karena belum ada rencana multi-leg yang disimpan.
- Ada 81 peringatan verifikasi jenis kendaraan transit pada hasil lama; ini bukan kehilangan jarak dan tidak memerlukan hitung ulang otomatis.

## Prinsip review

1. Lokasi asal harus jelas dan titik representatif harus valid sebelum routing.
2. Titik kota/kabupaten hanya disetujui jika kandidat kantor resmi cocok dengan wilayahnya.
3. KRL/MRT/LRT dibatasi ke preferensi transit yang sesuai; jenis kendaraan hasil API tetap diperiksa.
4. Ojol, kendaraan jalan raya, kereta, bus, dan jalan kaki dihitung sebagai segmen terpisah jika responden menggunakan kombinasi moda.
5. Jarak total perjalanan berbeda dari jarak yang relevan untuk emisi. Jalan kaki/sepeda tidak menambah jarak emisi kendaraan; akses jalan kaki pada rute transit dikeluarkan jika API memberi detail jarak transit.
6. Jangan mengubah PERLU_REVIEW menjadi BERHASIL hanya untuk mengejar angka selesai.
