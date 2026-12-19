// Migrasi berkas upload lama (UPLOAD_DIR lokal) ke bucket S3-compatible lewat adapter ObjectStore (ADR-0006 tahap 2).
//   npm run storage:migrate -- --dry-run                 # laporan saja, tidak menulis apa pun
//   npm run storage:migrate                              # pindahkan yang belum ada di bucket
//   npm run storage:migrate -- --prefix 3f             # hanya nama berkas berawalan "3f"
//   npm run storage:migrate -- --check                   # uji koneksi (PUT/HEAD/GET/DELETE objek uji di _preflight/)
// Opsi: --dir <path> (bawaan UPLOAD_DIR / ./storage/uploads), --concurrency N (bawaan 2, maks 8), --overwrite, --json.
// Avatar (data pribadi) dikecualikan secara bawaan (butuh DATABASE_URL baca-saja); --include-avatars [--pdp-basis-recorded] untuk menyertakan.
// Env: STORAGE_DRIVER=s3 + S3_* (sama dengan catalog). Kredensial TIDAK pernah dicetak.
// Aman: idempoten (objek dengan ukuran + MD5 sama dilewati), aman dihentikan (Ctrl-C selesaikan berkas berjalan lalu laporan)
// dan diulang, TIDAK menghapus berkas lokal. Konflik (nama sama, isi/ukuran beda) dilaporkan sebagai gagal, tidak ditimpa tanpa --overwrite.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createObjectStore, type ObjectStore } from "@rave/service-kit";

export const UPLOADS_PREFIX = "uploads/"; // sama dengan services/catalog/src/storage.ts
export const CHECK_PREFIX = "_preflight/";

// Salinan MIME catalog (mengimpor catalog/storage.ts memicu efek samping mkdir + createObjectStore).
const MIME: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".flac": "audio/flac",
  ".m4a": "audio/mp4",
  ".alac": "audio/mp4",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
  ".aac": "audio/aac",
  ".ogg": "audio/ogg",
  ".opus": "audio/ogg",
};
export const contentTypeOf = (name: string) =>
  MIME[name.slice(name.lastIndexOf(".")).toLowerCase()] ??
  "application/octet-stream";

export interface MigrateOptions {
  dir: string;
  dryRun?: boolean;
  prefix?: string;
  concurrency?: number;
  overwrite?: boolean;
  /** Nama berkas yang TIDAK boleh ikut (avatar = data pribadi, UU PDP Pasal 56). Dihitung di `avatars_skipped`. */
  exclude?: Set<string>;
  /** true bila diminta berhenti (SIGINT): berkas yang sedang berjalan diselesaikan, sisanya dilewati. */
  stopped?: () => boolean;
  onProgress?: (line: string) => void;
}
export interface Report {
  dryRun: boolean;
  scanned: number;
  moved: { count: number; bytes: number }; // dry-run: "akan dipindah"
  skipped: { count: number; bytes: number; noChecksum: number };
  failed: {
    count: number;
    bytes: number;
    items: { name: string; reason: string }[];
  };
  overwritten: { count: number; bytes: number }; // objek bucket yang ditimpa (--overwrite); dry-run: akan ditimpa
  avatars_skipped: number; // berkas purpose='avatar' yang sengaja tidak dipindah
  notProcessed: number; // dihentikan sebelum selesai
  denied: number; // jumlah respons 403 dari bucket (kredensial/izin)
}

/**
 * Hanya berkas di tingkat atas UPLOAD_DIR (nama upload bersifat datar: `uploads/<nama>`). Dilewati: subdirektori (`variants/` cache gambar,
 * `spectrum/` — tetap lokal, ADR-0006), artefak offline terenkripsi (`ofl-*`/`*.rofl`, tetap lokal), berkas sementara (`.part`) & tersembunyi.
 */
export async function* walk(root: string): AsyncGenerator<string> {
  let ents;
  try {
    ents = await readdir(root, { withFileTypes: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(`direktori sumber tidak ada: ${root}`);
    throw e;
  }
  ents.sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const e of ents) {
    if (!e.isFile()) continue; // direktori, symlink, dll.
    if (
      e.name.startsWith(".") ||
      e.name.endsWith(".part") ||
      e.name.startsWith("ofl-") ||
      e.name.endsWith(".rofl")
    )
      continue;
    yield e.name;
  }
}

const md5File = (path: string) =>
  new Promise<string>((res, rej) => {
    const h = createHash("md5");
    createReadStream(path)
      .on("data", (c) => h.update(c))
      .on("end", () => res(h.digest("hex")))
      .on("error", rej);
  });
/** ETag objek PUT tunggal = MD5 hex (S3/R2/MinIO). Multipart / SSE-KMS tidak → hanya ukuran yang bisa dibandingkan. */
const etagMd5 = (etag: string | null) =>
  etag && /^"?[0-9a-f]{32}"?$/i.test(etag)
    ? etag.replace(/"/g, "").toLowerCase()
    : null;

type Outcome = "moved" | "overwritten" | "skipped" | "skipped-nochecksum";

async function one(
  store: ObjectStore,
  o: MigrateOptions,
  name: string,
  size: number,
): Promise<Outcome> {
  const key = UPLOADS_PREFIX + name;
  const path = join(o.dir, name);
  const remote = await store.head(key);
  let replacing = false;
  if (remote) {
    const rmd5 = etagMd5(remote.etag);
    if (remote.size === size) {
      if (!rmd5) return "skipped-nochecksum";
      if ((await md5File(path)) === rmd5) return "skipped";
      if (!o.overwrite)
        throw new Error(
          "konflik: ukuran sama tetapi checksum berbeda (gunakan --overwrite bila lokal yang benar)",
        );
      replacing = true;
    } else if (!o.overwrite)
      throw new Error(
        `konflik: ukuran bucket ${remote.size} ≠ lokal ${size} (gunakan --overwrite bila lokal yang benar)`,
      );
    else replacing = true;
  }
  if (o.dryRun) return replacing ? "overwritten" : "moved";
  const local = await md5File(path);
  await store.put(key, createReadStream(path), size, contentTypeOf(name));
  const after = await store.head(key);
  if (!after || after.size !== size)
    throw new Error("verifikasi pasca-unggah gagal: ukuran objek tidak cocok");
  const am = etagMd5(after.etag);
  if (am && am !== local)
    throw new Error(
      "verifikasi pasca-unggah gagal: checksum objek tidak cocok",
    );
  return replacing ? "overwritten" : "moved";
}

/** Nama untuk dicetak: karakter kontrol (ESC dsb.) diganti agar nama berkas tak bisa memanipulasi terminal/log. */
export const printable = (n: string) =>
  // eslint-disable-next-line no-control-regex
  n.replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
/** Pesan galat jaringan: samarkan IP/host:port/nama host (tidak membocorkan topologi). */
export const scrub = (m: string) =>
  m
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?/g, "<host>")
    .replace(/\[[0-9a-f:]+\](?::\d+)?/gi, "<host>")
    .replace(/\b(ENOTFOUND|EAI_AGAIN)\s+\S+/g, "$1 <host>")
    .replace(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*:\d{2,5}\b/gi, "<host>");

/**
 * Endpoint S3 harus https (tidak bergantung NODE_ENV) kecuali host loopback atau --allow-insecure; userinfo di URL ditolak.
 * Mengembalikan pesan galat (tanpa nilai URL) atau null bila lolos.
 */
export function checkEndpoint(
  name: string,
  raw: string | undefined,
  allowInsecure = false,
): string | null {
  if (!raw) return null;
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return `${name} bukan URL yang valid`;
  }
  if (u.username || u.password)
    return `${name} tidak boleh memuat userinfo (user:pass@) — pakai S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY`;
  if (u.protocol === "https:") return null;
  const loop =
    ["127.0.0.1", "localhost", "[::1]", "::1"].includes(u.hostname) &&
    u.protocol === "http:";
  if (loop || (allowInsecure && u.protocol === "http:")) return null;
  return `${name} wajib https:// (http hanya untuk loopback; atau --allow-insecure secara sadar)`;
}

export const isLoopbackEndpoint = (raw: string) => {
  try {
    return ["127.0.0.1", "localhost", "[::1]", "::1"].includes(
      new URL(raw).hostname,
    );
  } catch {
    return false;
  }
};

/** Daftar `stored_name` upload purpose='avatar' (read-only; tabel catalog.uploads, kolom stored_name/purpose — migrasi 005/017). */
export async function loadAvatarNames(
  databaseUrl: string,
): Promise<Set<string>> {
  const { default: pg } = await import("pg");
  const c = new pg.Client({
    connectionString: databaseUrl,
    application_name: "rave-storage-migrate",
    options: "-c default_transaction_read_only=on -c statement_timeout=30000",
    connectionTimeoutMillis: 10_000,
  });
  try {
    await c.connect();
    const r = await c.query<{ stored_name: string }>(
      "SELECT stored_name FROM catalog.uploads WHERE purpose = 'avatar'",
    );
    return new Set(r.rows.map((x) => x.stored_name));
  } finally {
    await c.end().catch(() => {});
  }
}

export async function migrate(
  store: ObjectStore,
  o: MigrateOptions,
): Promise<Report> {
  const rep: Report = {
    dryRun: !!o.dryRun,
    scanned: 0,
    moved: { count: 0, bytes: 0 },
    skipped: { count: 0, bytes: 0, noChecksum: 0 },
    failed: { count: 0, bytes: 0, items: [] },
    overwritten: { count: 0, bytes: 0 },
    avatars_skipped: 0,
    notProcessed: 0,
    denied: 0,
  };
  const prev = store.onDenied;
  store.onDenied = (op) => {
    rep.denied++;
    prev?.(op);
  };
  const names: string[] = [];
  for await (const n of walk(o.dir)) {
    if (o.prefix && !n.startsWith(o.prefix)) continue;
    if (o.exclude?.has(n)) {
      rep.avatars_skipped++;
      continue;
    }
    names.push(n);
  }
  rep.scanned = names.length;
  let i = 0;
  const worker = async () => {
    for (;;) {
      if (o.stopped?.()) return;
      const idx = i++;
      if (idx >= names.length) return;
      const name = names[idx]!;
      let size = 0;
      try {
        size = (await stat(join(o.dir, name))).size;
        const out = await one(store, o, name, size);
        if (out === "moved") (rep.moved.count++, (rep.moved.bytes += size));
        else if (out === "overwritten")
          (rep.overwritten.count++, (rep.overwritten.bytes += size));
        else
          (rep.skipped.count++,
            (rep.skipped.bytes += size),
            out === "skipped-nochecksum" && rep.skipped.noChecksum++);
        o.onProgress?.(
          `${out === "moved" ? (o.dryRun ? "AKAN" : "PINDAH") : out === "overwritten" ? (o.dryRun ? "AKAN-TIMPA" : "TIMPA") : "LEWAT"} ${printable(name)} (${size} B)`,
        );
      } catch (e) {
        rep.failed.count++;
        rep.failed.bytes += size;
        const reason = scrub((e as Error).message).slice(0, 200); // pesan adapter sudah tanpa XML mentah/kunci
        const pn = printable(name);
        if (rep.failed.items.length < 50)
          rep.failed.items.push({ name: pn, reason });
        o.onProgress?.(`GAGAL ${pn}: ${reason}`);
      }
    }
  };
  await Promise.all(
    Array.from(
      { length: Math.min(8, Math.max(1, o.concurrency ?? 2)) },
      worker,
    ),
  );
  rep.notProcessed =
    names.length -
    rep.moved.count -
    rep.overwritten.count -
    rep.skipped.count -
    rep.failed.count;
  store.onDenied = prev;
  return rep;
}

/** Uji koneksi ringan: PUT → HEAD → GET → DELETE objek kecil di `_preflight/`. Mengembalikan daftar langkah (tanpa rahasia). */
export async function selfCheck(
  store: ObjectStore,
  id = `${Date.now()}-${process.pid}`,
): Promise<{ ok: boolean; steps: string[] }> {
  const key = `${CHECK_PREFIX}${id}`;
  const body = Buffer.from(`rave-preflight ${id}`);
  const steps: string[] = [];
  let ok = true;
  const step = async (label: string, fn: () => Promise<void>) => {
    if (!ok) return;
    try {
      await fn();
      steps.push(`${label}: ok`);
    } catch (e) {
      ok = false;
      steps.push(
        `${label}: GAGAL (${scrub((e as Error).message).slice(0, 120)})`,
      );
    }
  };
  await step("PUT", () => store.put(key, body, body.length, "text/plain"));
  await step("HEAD", async () => {
    const h = await store.head(key);
    if (!h)
      throw new Error(
        "objek tidak terbaca setelah PUT (403/404 — periksa izin Get/Head)",
      );
    if (h.size !== body.length) throw new Error("ukuran tidak cocok");
  });
  await step("GET", async () => {
    const g = await store.get(key);
    if (!g) throw new Error("objek tidak terbaca");
    const parts: Buffer[] = [];
    for await (const c of g.stream) parts.push(c as Buffer);
    if (!Buffer.concat(parts).equals(body)) throw new Error("isi tidak cocok");
  });
  // DELETE selalu dicoba (bersih-bersih) walau langkah sebelumnya gagal.
  try {
    await store.delete(key);
    if (ok) steps.push("DELETE: ok");
  } catch (e) {
    ok = false;
    steps.push(`DELETE: GAGAL (${scrub((e as Error).message).slice(0, 120)})`);
  }
  return { ok, steps };
}

const human = (n: number) =>
  n >= 2 ** 30
    ? `${(n / 2 ** 30).toFixed(2)} GiB`
    : n >= 2 ** 20
      ? `${(n / 2 ** 20).toFixed(2)} MiB`
      : n >= 1024
        ? `${(n / 1024).toFixed(1)} KiB`
        : `${n} B`;

async function main() {
  const argv = process.argv.slice(2);
  const has = (f: string) => argv.includes(f);
  const val = (f: string) =>
    argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined;
  const known = new Set([
    "--dry-run",
    "--check",
    "--overwrite",
    "--json",
    "--verbose",
    "--dir",
    "--prefix",
    "--concurrency",
    "--include-avatars",
    "--pdp-basis-recorded",
    "--allow-insecure",
    "--yes",
  ]);
  if (has("--delete-local")) {
    console.error(
      "--delete-local belum didukung: hapus berkas lokal hanya setelah verifikasi + drill pemulihan (docs/DEPLOYMENT.md §Migrasi berkas lama).",
    );
    process.exit(2);
  }
  for (const a of argv)
    if (a.startsWith("--") && !known.has(a))
      (console.error(`opsi tidak dikenal: ${a}`), process.exit(2));
  const bad = [
    checkEndpoint(
      "S3_ENDPOINT",
      process.env.S3_ENDPOINT,
      has("--allow-insecure"),
    ),
    checkEndpoint(
      "S3_PUBLIC_ENDPOINT",
      process.env.S3_PUBLIC_ENDPOINT,
      has("--allow-insecure"),
    ),
  ].find(Boolean);
  if (bad)
    (console.error(`konfigurasi storage tidak valid: ${bad}`), process.exit(2));
  const conc = val("--concurrency");
  if (conc !== undefined && !/^[1-9]\d*$/.test(conc))
    (console.error("--concurrency harus bilangan bulat positif"),
      process.exit(2));
  const store = (() => {
    try {
      return createObjectStore();
    } catch (e) {
      console.error(`konfigurasi storage tidak valid: ${(e as Error).message}`); // hanya nama variabel, bukan nilai
      process.exit(2);
    }
  })();
  if (!store)
    (console.error(
      "STORAGE_DRIVER=local — tidak ada bucket tujuan. Set STORAGE_DRIVER=s3 + S3_* di lingkungan skrip ini (bukan mengubah catalog).",
    ),
      process.exit(2));

  if (has("--check")) {
    const r = await selfCheck(store);
    r.steps.forEach((s) => console.log(s));
    console.log(r.ok ? "koneksi bucket OK" : "koneksi bucket GAGAL");
    process.exit(r.ok ? 0 : 1);
  }

  const includeAvatars = has("--include-avatars");
  if (
    includeAvatars &&
    !isLoopbackEndpoint(process.env.S3_ENDPOINT ?? "") &&
    !has("--pdp-basis-recorded")
  )
    (console.error(
      "--include-avatars ke endpoint non-loopback mewajibkan --pdp-basis-recorded (dasar transfer data pribadi, Pasal 56 UU PDP, sudah dicatat Legal).",
    ),
      process.exit(2));
  let exclude: Set<string> | undefined;
  if (!includeAvatars) {
    const dbu = process.env.DATABASE_URL;
    if (!dbu)
      (console.error(
        "DATABASE_URL wajib (baca-saja) untuk mengecualikan foto profil (data pribadi). Atau gunakan --include-avatars secara sadar.",
      ),
        process.exit(2));
    try {
      exclude = await loadAvatarNames(dbu);
    } catch (e) {
      console.error(
        `gagal membaca daftar avatar dari DB: ${scrub((e as Error).message).slice(0, 120)}`,
      );
      process.exit(2);
    }
  }
  const dir =
    val("--dir") ??
    process.env.UPLOAD_DIR ??
    join(dirname(fileURLToPath(import.meta.url)), "..", "storage", "uploads");
  let stop = false;
  process.on("SIGINT", () => {
    if (stop) process.exit(130);
    stop = true;
    console.error(
      "\nmenghentikan setelah berkas berjalan selesai (Ctrl-C lagi = paksa)…",
    );
  });
  const verbose = has("--verbose") && !has("--json");
  const overwrite = has("--overwrite");
  if (overwrite && !has("--dry-run")) {
    if (!has("--yes"))
      (console.error(
        "--overwrite pada migrasi nyata wajib disertai --yes. Aktifkan versioning bucket dulu; lihat dulu dengan --dry-run --overwrite.",
      ),
        process.exit(2));
    const pre = await migrate(store, {
      dir,
      dryRun: true,
      prefix: val("--prefix"),
      overwrite: true,
      exclude,
      concurrency: Number(conc) || 2,
    });
    console.error(
      `--overwrite: ${pre.overwritten.count} objek bucket (${human(pre.overwritten.bytes)}) akan ditimpa.`,
    );
  }
  const rep = await migrate(store, {
    dir,
    dryRun: has("--dry-run"),
    prefix: val("--prefix"),
    concurrency: Number(conc) || 2,
    overwrite,
    exclude,
    stopped: () => stop,
    onProgress: verbose
      ? (l) => console.error(l)
      : (l) => l.startsWith("GAGAL") && console.error(l),
  });
  if (has("--json")) console.log(JSON.stringify(rep));
  else {
    console.log(
      `${rep.dryRun ? "[DRY-RUN] " : ""}sumber: ${dir} → bucket ${store.bucket} (${UPLOADS_PREFIX})`,
    );
    console.log(
      `dipindai   : ${rep.scanned} berkas${val("--prefix") ? ` (prefix "${val("--prefix")}")` : ""}`,
    );
    console.log(
      `${rep.dryRun ? "akan pindah" : "dipindah   "}: ${rep.moved.count} berkas, ${human(rep.moved.bytes)}`,
    );
    console.log(
      `dilewati   : ${rep.skipped.count} berkas, ${human(rep.skipped.bytes)}${rep.skipped.noChecksum ? ` (${rep.skipped.noChecksum} dibandingkan ukuran saja — ETag bukan MD5)` : ""}`,
    );
    if (rep.overwritten.count || overwrite)
      console.log(
        `${rep.dryRun ? "akan ditimpa" : "ditimpa     "}: ${rep.overwritten.count} berkas, ${human(rep.overwritten.bytes)}`,
      );
    console.log(
      `avatar dilewati: ${rep.avatars_skipped}${includeAvatars ? " (--include-avatars aktif: avatar IKUT dipindah)" : " (data pribadi, tetap lokal)"}`,
    );
    console.log(
      `gagal      : ${rep.failed.count} berkas, ${human(rep.failed.bytes)}`,
    );
    for (const f of rep.failed.items.slice(0, 20))
      console.log(`  - ${f.name}: ${f.reason}`);
    if (rep.notProcessed)
      console.log(
        `belum diproses: ${rep.notProcessed} (dihentikan) — jalankan ulang, aman`,
      );
    if (rep.denied)
      console.log(
        `PERINGATAN: ${rep.denied} respons 403 dari bucket — periksa kredensial/izin (hasil "tidak ada" tidak dapat dipercaya)`,
      );
    console.log("berkas lokal TIDAK dihapus.");
  }
  process.exit(
    rep.failed.count > 0 || rep.denied > 0 || rep.notProcessed > 0 ? 1 : 0,
  );
}

const isMain =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain)
  main().catch(
    (e) => (
      console.error(`storage-migrate gagal: ${(e as Error).message}`),
      process.exit(1)
    ),
  );
