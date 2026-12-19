# Ketentuan Escrow & Layanan Kontrak Artis–Promotor RAVE

> **STATUS: DRAF v0.1-draft (20 Desember 2026), BELUM BERLAKU.**
> Draf kerja tim produk untuk **ditinjau dan disahkan advokat berlisensi di Indonesia** sebelum diterbitkan atau diwajibkan.
> Angka persentase, tenggat, dan denda TIDAK ditetapkan di sini: semuanya dibaca dari **kontrak yang ditandatangani**
> (snapshot beku) — isian bertanda `[…]` menunggu keputusan pemilik/advokat. Versi yang dicentang pengguna diisi di pengaturan
> `legal.escrow_terms_version` (kosong = gerbang persetujuan belum aktif). Jangan isi sebelum naskah ini disahkan.

Ketentuan ini adalah tambahan atas Syarat & Ketentuan Penggunaan RAVE (`SYARAT-KETENTUAN.md`) dan berlaku untuk **setiap transaksi
antara Promotor dan Artis (atau manajemennya)** yang dibuat melalui RAVE. Pengguna menyatakan menyetujuinya dengan mencentang kotak
persetujuan pada setiap aksi berikut: (1) Promotor mengirim penawaran/booking, (2) para pihak menandatangani kontrak,
(3) Promotor membayar escrow (DP/pelunasan), (4) pembatalan/denda dan konfirmasi pencairan dana.

## Pasal 1. Peran RAVE
1.1 RAVE adalah **penyedia layanan sistem elektronik** yang memfasilitasi negosiasi, pembuatan dan penandatanganan kontrak
elektronik, serta penampungan dana (escrow). RAVE **bukan pihak** dalam perjanjian pertunjukan antara Promotor dan Artis,
dan bukan penjamin pelaksanaan pertunjukan.
1.2 Kontrak dibuat dari templat berversi dan data kesepakatan terakhir. Kontrak yang ditandatangani kedua pihak tidak dapat
diubah; perubahan dilakukan lewat addendum atau kontrak versi baru yang ditandatangani ulang.

## Pasal 2. Penawaran dan Booking
2.1 Penawaran Promotor (honor, persentase DP, tenggat pelunasan) bersifat mengikat sejak disetujui Artis/manajemennya.
2.2 Promotor menjamin identitas, kewenangan bertindak atas nama organisasinya, dan keaslian data acara.

## Pasal 3. Penandatanganan Kontrak
3.1 Tanda tangan elektronik dilakukan dengan verifikasi OTP; setiap akun hanya boleh mewakili satu pihak per kontrak.
3.2 Pajak, komisi platform, dan pembagian dana (split) yang berlaku adalah yang **tercetak di kontrak yang ditandatangani**,
bukan pengaturan platform saat pencairan.

## Pasal 4. Escrow, DP, dan Pelunasan
4.1 Promotor membayar DP dan pelunasan ke rekening escrow RAVE melalui payment gateway. Dana ditahan sampai syarat pencairan terpenuhi.
4.2 Pelunasan wajib dibayar paling lambat **[… hari]** sebelum acara; keterlambatan dapat menjadikan booking berstatus berisiko
dan dapat berakibat DP hangus sesuai kontrak.
4.3 Biaya payment gateway dan biaya layanan: **[…]** (sesuai tagihan yang ditampilkan sebelum pembayaran).

## Pasal 5. Pembatalan dan Denda
5.1 Pembatalan sebelum kontrak sah tidak menimbulkan kewajiban dana.
5.2 Pembatalan setelah kontrak sah mengikuti matriks pembatalan dalam kontrak (berdasarkan jarak hari ke acara dan pihak yang
membatalkan), termasuk kompensasi Artis **[…% fee]** bila Artis membatalkan, dan pengembalian dana kepada Promotor sesuai kontrak.
5.3 **Force majeure** tidak dapat dinyatakan sepihak: klaim wajib disertai bukti, dana dibekukan, dan mediator RAVE memutuskan.

## Pasal 6. Pencairan dan Pembagian Dana
6.1 Setelah acara selesai dan kedua pihak mengonfirmasi (atau sesuai tenggat/putusan sengketa), dana dicairkan setelah dipotong
pajak dan komisi sesuai kontrak, lalu dibagikan kepada penerima menurut split yang tertera di kontrak.
6.1a **Pencairan otomatis.** Bila hanya satu pihak yang mengonfirmasi "Show Done" dan pihak lain tidak merespons serta tidak membuka sengketa, dana dicairkan otomatis **24 jam setelah acara/konfirmasi pertama** (jendela auto-complete sistem). Dengan menandatangani kontrak dan membayar escrow, para pihak **menyetujui mekanisme pencairan otomatis ini** dan bahwa diam setelah jendela tersebut dianggap tidak ada keberatan. [Angka jendela dan titik mulai dikonfirmasi advokat.]
6.2 Pembagian dilakukan dalam rupiah utuh; sisa pembulatan dialokasikan dengan metode sisa terbesar sehingga total pembagian
selalu sama dengan jumlah yang dicairkan.
6.3 Pencairan ke rekening bank mensyaratkan verifikasi identitas dan kecocokan nama pemilik rekening.

## Pasal 7. Sengketa
7.1 Pihak yang keberatan dapat membuka sengketa melalui RAVE; dana terkait dibekukan selama proses mediasi.
7.2 Dengan menandatangani kontrak dan membayar escrow, para pihak **menyetujui bahwa putusan mediator RAVE** atas pembagian dana yang ditahan (termasuk klaim force majeure dan biaya riil) mengikat untuk pencairan dana tersebut. Keputusan mediasi RAVE bersifat final untuk pembagian dana yang ditahan; tidak menghilangkan hak para pihak menempuh
jalur hukum. Hukum yang berlaku dan forum penyelesaian: **[… — ditentukan advokat]**.

## Pasal 8. Catatan Persetujuan
Setiap persetujuan atas Ketentuan ini dicatat per transaksi (siapa, peran, aksi, versi, waktu, alamat IP) pada jejak audit
yang tidak dapat diubah, dan dapat ditampilkan kepada para pihak serta pihak berwenang bila diperlukan.

---
### Catatan internal (tidak ikut diterbitkan)
- **Hash naskah:** setelah naskah disahkan dan diterbitkan, hitung `sha256sum` berkas yang diterbitkan dan isi `legal.escrow_terms_sha256`
  BERSAMA `legal.escrow_terms_version`; hash itu dicatat di setiap persetujuan sebagai bukti isi yang disetujui.
- **Retensi bukti (untuk advokat):** catatan persetujuan memuat alamat IP dan user agent yang merupakan data pribadi (UU PDP). Tentukan dasar
  pemrosesan (pelaksanaan kontrak/kepentingan sah), jangka retensi (usulan: selama kontrak + masa daluwarsa gugatan), dan perlakuan saat
  penghapusan akun (catatan bersifat append-only; perlu keputusan anonimisasi vs. pengecualian kewajiban hukum), lalu cantumkan di Kebijakan Privasi.
- Halaman web publik untuk naskah ini belum ada; UI menaut ke `/ketentuan#escrow` sementara. Tambahkan halaman/route khusus
  setelah naskah disahkan (butuh locale publik).
- Pertanyaan terbuka untuk advokat/pemilik: batas hari pelunasan, persentase denda default, hukum yang berlaku & forum sengketa,
  perlakuan pajak atas biaya layanan, kewajiban e-Meterai.
