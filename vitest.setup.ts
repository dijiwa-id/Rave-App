// Hermetis: tes tidak boleh menyentuh service dev yang kebetulan berjalan di mesin (platform :4009, catalog :4002, …).
// Tanpa ini `callService`/`fetchIntegrationStrict`/`getIntegration` ke URL bawaan membaca konfigurasi dasbor & status storage sungguhan,
// sehingga tes "platform tak terjangkau" / driver local gagal hanya bila stack `./rave` sedang hidup. Port 1 = tertutup (ECONNREFUSED).
// Tes yang butuh service tiruan menimpa `<NAMA>_URL` sendiri di dalam berkasnya.
for (const n of ['IAM', 'CATALOG', 'LIBRARY', 'PLAYBACK', 'BOOKING', 'FINANCE', 'TICKETING', 'NOTIFICATION', 'PLATFORM', 'LIVE', 'ADS']) process.env[`${n}_URL`] = 'http://127.0.0.1:1';
