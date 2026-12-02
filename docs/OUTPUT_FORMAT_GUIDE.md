# Panduan Format Output (`Master_Hasil_Jarak_Trisakti.xlsx`)

Workbook hasil ekspor mempertahankan **nama sheet master asli, jumlah baris yang sama persis, urutan baris asli, dan seluruh nilai mentah asli tanpa mutasi**.

## Struktur Sheet Workbook Hasil

1. **Sheet Master Asli** (misal `Master_Data_Survei` atau `Master_Data_Gabungan`):
   - Memuat seluruh kolom asli (kecuali kolom PII apabila opsi **Mode Anonim** dipilih, menghasilkan `Master_Hasil_Jarak_Trisakti_Anonim.xlsx`).
   - Menambahkan tepat **17 kolom hasil teraudit** di sebelah kanan.
2. **`RINGKASAN`**: Ringkasan jumlah responden, grup rute unik, duplikat dihemat, distribusi seluruh status, profil keberangkatan, kebijakan routing, dan permintaan sesi lokal.
3. **`DETAIL_SEGMEN`**: Rincian per segmen perjalanan (jarak, moda kanonis, layanan/operator teramati, verifikasi layanan, verifikasi simpul transfer, dan status segmen).
4. **`PERLU_REVIEW`**: Daftar khusus baris yang tidak `BERHASIL` / `BERHASIL_DENGAN_PROKSI` beserta alasan eksplisit dan catatan validasi untuk tindak lanjut peneliti.
5. **`LOG_PROSES`**: Jejak eksekusi sesi yang telah dibersihkan dari pola kunci API maupun PII.

## Definisi 17 Kolom Output

| No | Nama Kolom | Penjelasan |
|---|---|---|
| 1 | `ID_Rute_Grup` | Identifier grup deduplikasi (`RG-0001`, dst.). |
| 2 | `Status_Perhitungan` | `BERHASIL`, `BERHASIL_DENGAN_PROKSI`, `PERLU_REVIEW`, `DILEWATI`, `MODE_TIDAK_TERSEDIA`, `TRANSFER_BELUM_TERVERIFIKASI`, `INCOMPLETE`, `GAGAL`, atau `BELUM_DIPROSES`. |
| 3 | `Jarak_Total_km` | Jarak jaringan total (km). **Selalu kosong** jika status bukan `BERHASIL` atau `BERHASIL_DENGAN_PROKSI`. |
| 4 | `Jarak_Total_m` | Jarak jaringan total (meter). **Selalu kosong** jika tidak valid. |
| 5 | `Jarak_Transit_km` | Porsi jarak segmen angkutan umum (km). |
| 6 | `Jarak_Jalan_Kaki_km` | Porsi jarak jalan kaki akses/egress/transfer (km). |
| 7 | `Durasi_Menit_Info_Saja` | Estimasi durasi perjalanan (menit) — **hanya informasi**, bukan kriteria pemilihan utama. |
| 8 | `Presisi_Titik_Asal` | `EXACT_ADDRESS`, `PLACE_SPECIFIC`, `SUBDISTRICT_PROXY`, `CITY_PROXY`, atau `UNRESOLVED`. |
| 9 | `Status_Proksi_Asal` | `NON_PROKSI`, `PROKSI (SUBDISTRICT_PROXY / CITY_PROXY)`, atau `TIDAK_TERPECAHKAN`. |
| 10 | `Titik_Asal_Terpakai` | Alamat/titik proksi terstandardisasi yang benar-benar dipakai pada perhitungan. |
| 11 | `Moda_Terpakai` | Moda kanonis berangkat yang dipakai (urutan multimoda dipisahkan `->`). |
| 12 | `Kategori_Keputusan_Moda` | `EXPLICIT`, `INFERRED`, `AMBIGUOUS`, atau `UNRESOLVED`. |
| 13 | `Confidence_Moda` | `HIGH`, `MEDIUM`, atau `LOW`. |
| 14 | `Jumlah_Segmen` | Jumlah segmen perjalanan yang dievaluasi. |
| 15 | `Sumber_Hasil` | `API`, `CACHE_VALID`, `HISTORICAL_REFERENCE`, `DRY_RUN_MOCK`, atau `NONE`. |
| 16 | `Alasan_Keputusan` | Narasi ringkas mengapa rute dipilih, ditandai proksi, atau ditahan untuk review. |
| 17 | `Catatan_Validasi` | Catatan proksi, alternatif pipe `|`, konflik kolom, moda pulang yang diabaikan, dan proksi jaringan teknis (`NETWORK_PROXY`). |
