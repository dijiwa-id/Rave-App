// Migrasi berkas upload lama (UPLOAD_DIR lokal) ke bucket S3-compatible lewat adapter ObjectStore (ADR-0006 tahap 2).
//   npm run storage:migrate -- --dry-run                 # laporan saja, tidak menulis apa pun
//   npm run storage:migrate                              # pindahkan yang belum ada di bucket
//   npm run storage:migrate -- --prefix 3f             # hanya nama berkas berawalan "3f"
//   npm run storage:migrate -- --check                   # uji koneksi (PUT/HEAD/GET/DELETE objek uji di _preflight/)
// Opsi: --dir <path> (bawaan UPLOAD_DIR / ./storage/uploads), --concurrency N (bawaan 2, maks 8), --overwrite, --json.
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

type Outcome = "moved" | "skipped" | "skipped-nochecksum";

async function one(
  store: ObjectStore,
  o: MigrateOptions,
  name: string,
  size: number,
): Promise<Outcome> {
  const key = UPLOADS_PREFIX + name;
  const path = join(o.dir, name);
  const remote = await store.head(key);
  if (remote) {
    const rmd5 = etagMd5(remote.etag);
    if (remote.size === size) {
      if (!rmd5) return "skipped-nochecksum";
      if ((await md5File(path)) === rmd5) return "skipped";
      if (!o.overwrite)
        throw new Error(
          "konflik: ukuran sama tetapi checksum berbeda (gunakan --overwrite bila lokal yang benar)",
        );
    } else if (!o.overwrite)
      throw new Error(
        `konflik: ukuran bucket ${remote.size} ≠ lokal ${size} (gunakan --overwrite bila lokal yang benar)`,
      );
  }
  if (o.dryRun) return "moved";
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
  return "moved";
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
    notProcessed: 0,
    denied: 0,
  };
  const prev = store.onDenied;
  store.onDenied = (op) => {
    rep.denied++;
    prev?.(op);
  };
  const names: string[] = [];
  for await (const n of walk(o.dir))
    if (!o.prefix || n.startsWith(o.prefix)) names.push(n);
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
        else
          (rep.skipped.count++,
            (rep.skipped.bytes += size),
            out === "skipped-nochecksum" && rep.skipped.noChecksum++);
        o.onProgress?.(
          `${out === "moved" ? (o.dryRun ? "AKAN" : "PINDAH") : "LEWAT"} ${name} (${size} B)`,
        );
      } catch (e) {
        rep.failed.count++;
        rep.failed.bytes += size;
        const reason = (e as Error).message.slice(0, 200); // pesan adapter sudah tanpa XML mentah/kunci
        if (rep.failed.items.length < 50)
          rep.failed.items.push({ name, reason });
        o.onProgress?.(`GAGAL ${name}: ${reason}`);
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
    names.length - rep.moved.count - rep.skipped.count - rep.failed.count;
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
      steps.push(`${label}: GAGAL (${(e as Error).message.slice(0, 120)})`);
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
    steps.push(`DELETE: GAGAL (${(e as Error).message.slice(0, 120)})`);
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
  const rep = await migrate(store, {
    dir,
    dryRun: has("--dry-run"),
    prefix: val("--prefix"),
    concurrency: Number(val("--concurrency")) || 2,
    overwrite: has("--overwrite"),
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
