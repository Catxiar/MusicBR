# Music Rating Studio

Aplikasi untuk memutar musik, memberi rating, dan menyimpan penilaian.

Rating 0 dibedakan dari lagu yang belum dinilai. Rating lama dimigrasikan
otomatis, dan salinan browser serta komputer digabungkan per lagu/kriteria
ketika aplikasi lokal terbuka. Perubahan yang lebih baru menang bila nilai yang
sama berbeda; nilai dari kriteria berbeda tetap dipertahankan.

Di bagian **Koleksi musik**, CSV dapat diekspor atau diimpor, sedangkan **Backup
JSON** menyimpan rating dan metadata lagu YouTube. Impor menggabungkan data,
bukan mengganti seluruh koleksi; nilai CSV mengisi rating yang belum ada,
sedangkan nilai JSON dibandingkan memakai waktu per kriteria. File audio lokal
tidak disalin ke backup.
Gunakan **Urungkan** untuk membatalkan perubahan rating terakhir. **Kosongkan
koleksi** hanya menghapus lagu dari tampilan aplikasi, sedangkan **Kosongkan
permanen** juga menghapus file audio di folder unduhan server. File yang dipilih
langsung dari browser dan rating lagu tidak dihapus. Penghapusan permanen ditolak
selama masih ada unduhan yang berjalan. Lagu YouTube yang sama dikenali dari ID
video meskipun ditambahkan melalui URL atau playlist berbeda. Daftar dapat
diurutkan berdasarkan nama atau skor.

Bagian **Battle musik** membandingkan dua lagu sekaligus. Putar kandidat, lalu
pilih pemenang, seri, atau ganti pasangan; rating aspek disembunyikan selama
battle. Ranking Glicko-2 dan riwayat duel disimpan bersama rating serta ikut
terbawa saat data browser dan server digabungkan atau saat backup JSON dibuat.
Gunakan **Reset ELO** untuk menghapus hasil battle dan memulai ranking dari awal;
rating aspek lagu tidak ikut terhapus.
Setiap file audio di koleksi juga memiliki tombol **Unduh** untuk menyimpannya
kembali melalui browser; ini berlaku untuk file lokal yang dipilih dan MP3 yang
tersedia di folder unduhan server.

## Menjalankan semua fitur secara lokal

Jalankan server Python dari folder proyek:

```powershell
python v2.py
```

Buka <http://127.0.0.1:8000>. Unduhan YouTube, pemilihan lagu playlist,
dan daftar file unduhan memerlukan `yt-dlp` serta FFmpeg.
Unduhan berjalan satu per satu dengan antrean maksimal 10 tugas aktif/menunggu;
hasil tugas terminal disimpan sementara untuk melihat progres.
Pemrosesan time-stretch berkualitas tinggi untuk audio lokal memerlukan browser
modern pada HTTPS atau localhost. Jika tidak tersedia, browser tetap memakai
pemrosesan audio bawaan.

Untuk membangun ulang aset pemrosesan audio setelah mengubah dependensinya,
jalankan `npm install` lalu `npm run build:audio`.

### Mengunduh ke HP lewat jaringan lokal

Pastikan komputer dan HP tersambung ke jaringan Wi-Fi yang sama. Jalankan
server dengan alamat jaringan lokal aktif:

```powershell
$env:MUSIC_RATING_HOST="0.0.0.0"
python v2.py
```

Buka aplikasi di HP menggunakan alamat IP komputer, misalnya
`http://192.168.1.10:8000`. Setelah server selesai menyiapkan satu lagu,
unduhan ke HP dimulai otomatis. Browser HP yang menentukan lokasi simpan
(biasanya folder Downloads). Jika browser tidak memulai otomatis, ketuk tautan
lagu yang tampil; untuk playlist, ketuk setiap lagu.

## Deploy frontend ke Vercel

Hubungkan repository ini sebagai proyek Vercel tanpa build command. Konfigurasi
di `vercel.json` mengarahkan alamat utama ke `Rating.html`.

Pada Vercel, rating disimpan di `localStorage` browser, file audio lokal tetap
diputar langsung di browser, dan preview video YouTube satuan tersedia. Fitur
yang membutuhkan server Python (`yt-dlp`, pemilihan/preview playlist, unduhan,
dan daftar hasil unduhan) hanya tersedia saat aplikasi dijalankan secara lokal.
Vercel tidak menyediakan penyimpanan filesystem persisten atau proses unduhan
berdurasi panjang untuk server Python ini.
