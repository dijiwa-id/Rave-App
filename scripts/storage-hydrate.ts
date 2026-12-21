// Unduh balik objek `uploads/` yang TIDAK ada di UPLOAD_DIR lokal — langkah wajib sebelum kembali ke STORAGE_DRIVER=local
// bila eviction cache pernah menyala (ADR-0006 tahap 2). Kebalikan dari storage-migrate.
//   npm run storage:hydrate -- --dry-run        # laporan saja
//   npm run storage:hydrate                     # unduh yang hilang, verifikasi MD5
// Opsi: --dir <path> (bawaan UPLOAD_DIR / ./storage/uploads), --concurrency N (bawaan 2, maks 8), --json, --verbose.
// Env: STORAGE_DRIVER=s3 + S3_* (sama dengan catalog) dan DATABASE_URL (BACA-SAJA; skema catalog) untuk daftar nama berkas.
// Daftar nama: catalog.uploads.stored_name + semua rendisi (renditions.*.url). Berkas `ofl-*` (artefak offline) & subfolder tidak
// ikut (turunan lokal, tak ada di bucket).
// Aman: idempoten (berkas lokal yang sudah ada dilewati), unduh ke `.part` lalu rename atomik setelah verifikasi (MD5 == ETag bila
// ETag MD5 polos; selain itu ukuran == Content-Length), TIDAK menghapus/menimpa apa pun. Keluar 0 hanya bila semua nama ada di lokal.
import { createWriteStream } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createObjectStore, etagMd5, md5File, type ObjectStore } from "@rave/service-kit";

export const UPLOADS_PREFIX = "uploads/"; // sama dengan services/catalog/src/storage.ts
const SAFE_NAME = /^[\w][\w.-]*$/;

export interface HydrateOptions {
  dir: string;
  names: Iterable<string>;
  dryRun?: boolean;
  concurrency?: number;
  onProgress?: (line: string) => void;
}
export interface HydrateReport {
  dryRun: boolean;
  scanned: number;
  present: number; // sudah ada di lokal
  downloaded: { count: number; bytes: number }; // dry-run: "akan diunduh"
  missingInBucket: string[]; // tidak ada di lokal DAN tidak di bucket (kehilangan data!)
  failed: { name: string; reason: string }[];
}

/** Daftar nama berkas yang dirujuk DB (read-only): stored_name + URL rendisi. */
export async function loadNames(databaseUrl: string): Promise<Set<string>> {
  const { default: pg } = await import("pg");
  const c = new pg.Client({
    connectionString: databaseUrl,
    application_name: "rave-storage-hydrate",
    options: "-c default_transaction_read_only=on -c statement_timeout=60000",
    connectionTimeoutMillis: 10_000,
  });
  const names = new Set<string>();
  try {
    await c.connect();
    const r = await c.query<{ n: string }>(
      `SELECT stored_name AS n FROM catalog.uploads WHERE completed_at IS NOT NULL
       UNION
       SELECT split_part(split_part(v->>'url', '/v1/catalog/media/', 2), '?', 1) AS n
         FROM catalog.uploads u, jsonb_each(coalesce(u.renditions, '{}'::jsonb)) AS e(k, v)
        WHERE u.completed_at IS NOT NULL AND v->>'url' LIKE '/v1/catalog/media/%'`,
    );
    for (const x of r.rows) if (x.n) names.add(x.n);
  } finally {
    await c.end().catch(() => {});
  }
  return names;
}

async function one(store: ObjectStore, dir: string, name: string, dryRun: boolean): Promise<{ r: "present" | "downloaded" | "missing"; size: number }> {
  const path = join(dir, name);
  const have = await stat(path).catch(() => null);
  if (have?.isFile()) return { r: "present", size: 0 };
  const key = UPLOADS_PREFIX + name;
  const remote = await store.head(key);
  if (!remote) return { r: "missing", size: 0 };
  if (dryRun) return { r: "downloaded", size: remote.size };
  const tmp = `${path}.hydrate-${process.pid}.part`;
  try {
    const o = await store.get(key);
    if (!o) return { r: "missing", size: 0 };
    await pipeline(o.stream, createWriteStream(tmp));
    const size = (await stat(tmp)).size;
    if (size !== remote.size) throw new Error(`verifikasi gagal: ukuran ${size} ≠ ${remote.size}`);
    const rmd5 = etagMd5(remote.etag);
    if (rmd5 && (await md5File(tmp)) !== rmd5) throw new Error("verifikasi gagal: MD5 tidak cocok dengan ETag bucket");
    if ((await stat(path).catch(() => null))?.isFile()) {
      await rm(tmp, { force: true }); // muncul selagi mengunduh → jangan timpa
      return { r: "present", size: 0 };
    }
    await rename(tmp, path);
    return { r: "downloaded", size: remote.size };
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

export async function hydrate(store: ObjectStore, o: HydrateOptions): Promise<HydrateReport> {
  const rep: HydrateReport = { dryRun: !!o.dryRun, scanned: 0, present: 0, downloaded: { count: 0, bytes: 0 }, missingInBucket: [], failed: [] };
  const queue = [...new Set(o.names)].filter((n) => SAFE_NAME.test(n) && !n.startsWith("ofl-") && !n.endsWith(".part")).sort();
  const workers = Math.min(8, Math.max(1, o.concurrency ?? 2));
  let i = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      for (;;) {
        const name = queue[i++];
        if (name === undefined) return;
        rep.scanned++;
        try {
          const { r, size } = await one(store, o.dir, name, !!o.dryRun);
          if (r === "present") rep.present++;
          else if (r === "missing") {
            rep.missingInBucket.push(name);
            o.onProgress?.(`HILANG ${name}: tidak ada di lokal maupun bucket`);
          } else {
            rep.downloaded.count++;
            rep.downloaded.bytes += size;
            o.onProgress?.(`${o.dryRun ? "akan unduh" : "diunduh"} ${name}`);
          }
        } catch (e) {
          rep.failed.push({ name, reason: (e as Error).message.slice(0, 200) });
          o.onProgress?.(`GAGAL ${name}: ${(e as Error).message.slice(0, 120)}`);
        }
      }
    }),
  );
  rep.missingInBucket.sort();
  return rep;
}

async function main() {
  const argv = process.argv.slice(2);
  const has = (f: string) => argv.includes(f);
  const val = (f: string) => (argv.includes(f) ? argv[argv.indexOf(f) + 1] : undefined);
  const known = new Set(["--dry-run", "--json", "--verbose", "--dir", "--concurrency"]);
  for (const a of argv) if (a.startsWith("--") && !known.has(a)) (console.error(`opsi tidak dikenal: ${a}`), process.exit(2));
  const conc = val("--concurrency");
  if (conc !== undefined && !/^[1-9]\d*$/.test(conc)) (console.error("--concurrency harus bilangan bulat positif"), process.exit(2));
  const store = (() => {
    try {
      return createObjectStore();
    } catch (e) {
      console.error(`konfigurasi storage tidak valid: ${(e as Error).message}`);
      process.exit(2);
    }
  })();
  if (!store) (console.error("STORAGE_DRIVER=local — tidak ada bucket sumber. Jalankan dengan STORAGE_DRIVER=s3 + S3_* di lingkungan skrip ini."), process.exit(2));
  const dbu = process.env.DATABASE_URL;
  if (!dbu) (console.error("DATABASE_URL wajib (baca-saja) untuk daftar nama berkas."), process.exit(2));
  const dir = val("--dir") ?? process.env.UPLOAD_DIR ?? join(dirname(fileURLToPath(import.meta.url)), "..", "storage", "uploads");
  let names: Set<string>;
  try {
    names = await loadNames(dbu);
  } catch (e) {
    console.error(`gagal membaca daftar berkas dari DB: ${(e as Error).message.replace(/postgres(ql)?:\/\/\S+/gi, "postgres://***").slice(0, 120)}`);
    process.exit(2);
  }
  const verbose = has("--verbose") && !has("--json");
  const rep = await hydrate(store, {
    dir,
    names,
    dryRun: has("--dry-run"),
    concurrency: Number(conc) || 2,
    onProgress: verbose ? (l) => console.error(l) : (l) => /^(GAGAL|HILANG)/.test(l) && console.error(l),
  });
  if (has("--json")) console.log(JSON.stringify(rep));
  else {
    console.log(`${rep.dryRun ? "[DRY-RUN] " : ""}bucket ${store.bucket} (${UPLOADS_PREFIX}) → ${dir}`);
    console.log(`dirujuk DB : ${rep.scanned} berkas`);
    console.log(`sudah lokal: ${rep.present}`);
    console.log(`${rep.dryRun ? "akan unduh " : "diunduh    "}: ${rep.downloaded.count} berkas, ${rep.downloaded.bytes} B`);
    console.log(`hilang di keduanya: ${rep.missingInBucket.length}`);
    for (const n of rep.missingInBucket.slice(0, 20)) console.log(`  - ${n}`);
    console.log(`gagal      : ${rep.failed.length}`);
    for (const f of rep.failed.slice(0, 20)) console.log(`  - ${f.name}: ${f.reason}`);
    if (!rep.dryRun && !rep.failed.length && !rep.missingInBucket.length) console.log("OK — semua berkas yang dirujuk DB ada di lokal; aman kembali ke STORAGE_DRIVER=local.");
  }
  process.exit(rep.failed.length || rep.missingInBucket.length ? 1 : 0);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main().catch((e) => (console.error(`storage-hydrate gagal: ${(e as Error).message}`), process.exit(1)));
