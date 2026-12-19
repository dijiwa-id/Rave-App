import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObjectStore } from "@rave/service-kit";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  checkEndpoint,
  migrate,
  printable,
  scrub,
  selfCheck,
  walk,
} from "./storage-migrate.js";

// S3 tiruan dalam proses: ETag = MD5 (seperti S3/R2/MinIO untuk PUT tunggal); prefiks `forbidden/` → 403; `noetag-mode` mengubah ETag.
const objs = new Map<string, { body: Buffer; ct: string }>();
let calls: string[] = [];
let etagMode: "md5" | "opaque" = "md5";
let failPutOnce: string | null = null;
let srv: http.Server;
let store: ObjectStore;
let dir: string;

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    const key = decodeURIComponent(
      (req.url ?? "").split("?")[0]!.replace(/^\/bkt\//, ""),
    );
    calls.push(`${req.method} ${key}`);
    if (key.startsWith("uploads/deny-") && req.method !== "PUT")
      return void res.writeHead(403).end();
    const etag = (b: Buffer) =>
      etagMode === "md5"
        ? `"${createHash("md5").update(b).digest("hex")}"`
        : '"abc-2"';
    if (req.method === "PUT") {
      const parts: Buffer[] = [];
      req.on("data", (c) => parts.push(c));
      req.on("end", () => {
        if (failPutOnce && key === failPutOnce)
          return void (
            (failPutOnce = null),
            res.writeHead(500).end("<Error><Code>InternalError</Code></Error>")
          );
        objs.set(key, {
          body: Buffer.concat(parts),
          ct: String(req.headers["content-type"]),
        });
        res.writeHead(200).end();
      });
      return;
    }
    const o = objs.get(key);
    if (!o) return void res.writeHead(404).end();
    if (req.method === "DELETE")
      return void (objs.delete(key), res.writeHead(204).end());
    if (req.method === "HEAD")
      return void res
        .writeHead(200, {
          "content-length": o.body.length,
          "content-type": o.ct,
          etag: etag(o.body),
        })
        .end();
    res
      .writeHead(200, { "content-length": o.body.length, "content-type": o.ct })
      .end(o.body);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  store = new ObjectStore({
    endpoint: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
    region: "auto",
    bucket: "bkt",
    accessKeyId: "AK",
    secretAccessKey: "SK",
  });
});
afterAll(() => new Promise((r) => srv.close(r)));
beforeEach(() => {
  objs.clear();
  calls = [];
  etagMode = "md5";
  failPutOnce = null;
  dir = mkdtempSync(join(tmpdir(), "rave-mig-"));
  writeFileSync(join(dir, "a.wav"), "AAAA");
  writeFileSync(join(dir, "b.jpg"), "BBBBBB");
  writeFileSync(join(dir, "c.mp3"), "CC");
  mkdirSync(join(dir, "variants"));
  writeFileSync(join(dir, "variants", "v.webp"), "V");
  writeFileSync(join(dir, "ofl-1-v1-ab.rofl"), "offline");
  writeFileSync(join(dir, "x.wav.123.part"), "sementara");
  writeFileSync(join(dir, ".hidden"), "h");
});

describe("storage-migrate", () => {
  it("walk hanya tingkat atas; lewati .part, tersembunyi, subdirektori (variants/), artefak offline", async () => {
    const got: string[] = [];
    for await (const n of walk(dir)) got.push(n);
    expect(got).toEqual(["a.wav", "b.jpg", "c.mp3"]);
  });

  it("dry-run: hanya laporan, tidak ada PUT", async () => {
    const r = await migrate(store, { dir, dryRun: true });
    expect(r).toMatchObject({
      dryRun: true,
      scanned: 3,
      moved: { count: 3, bytes: 12 },
      skipped: { count: 0 },
      failed: { count: 0 },
      denied: 0,
    });
    expect(calls.some((c) => c.startsWith("PUT"))).toBe(false);
    expect(objs.size).toBe(0);
  });

  it("migrasi memindahkan semua dengan content-type benar, lalu idempoten (jalankan ulang = semua dilewati, nol PUT)", async () => {
    const r = await migrate(store, { dir });
    expect(r).toMatchObject({
      scanned: 3,
      moved: { count: 3, bytes: 12 },
      failed: { count: 0 },
      notProcessed: 0,
    });
    expect(objs.get("uploads/c.mp3")).toMatchObject({ ct: "audio/mpeg" });
    expect(objs.get("uploads/b.jpg")!.body.toString()).toBe("BBBBBB");
    expect(objs.has("uploads/x.wav.123.part")).toBe(false);
    calls = [];
    const r2 = await migrate(store, { dir });
    expect(r2).toMatchObject({
      moved: { count: 0 },
      skipped: { count: 3, bytes: 12, noChecksum: 0 },
      failed: { count: 0 },
    });
    expect(calls.filter((c) => c.startsWith("PUT"))).toEqual([]);
    expect(existsSync(join(dir, "a.wav"))).toBe(true); // berkas lokal tidak dihapus
  });

  it("filter prefix; hanya berkas berawalan itu yang disentuh", async () => {
    const r = await migrate(store, { dir, prefix: "c" });
    expect(r.scanned).toBe(1);
    expect([...objs.keys()]).toEqual(["uploads/c.mp3"]);
  });

  it("konflik (ukuran/isi beda) = gagal & tidak ditimpa; --overwrite menimpa", async () => {
    objs.set("uploads/a.wav", { body: Buffer.from("ZZZZ"), ct: "audio/wav" }); // ukuran sama, isi beda
    objs.set("uploads/b.jpg", { body: Buffer.from("B"), ct: "image/jpeg" }); // ukuran beda
    const r = await migrate(store, { dir });
    expect(r).toMatchObject({ moved: { count: 1 }, failed: { count: 2 } });
    const rs = r.failed.items.map((f) => f.reason).join("|");
    expect(rs).toMatch(/checksum berbeda/);
    expect(rs).toMatch(/ukuran bucket 1 ≠ lokal 6/);
    expect(objs.get("uploads/a.wav")!.body.toString()).toBe("ZZZZ");
    const r2 = await migrate(store, { dir, overwrite: true });
    expect(r2.failed.count).toBe(0);
    expect(objs.get("uploads/a.wav")!.body.toString()).toBe("AAAA");
  });

  it("ETag bukan MD5 (multipart/KMS): dibandingkan ukuran saja dan dilaporkan", async () => {
    await migrate(store, { dir });
    etagMode = "opaque";
    const r = await migrate(store, { dir });
    expect(r.skipped).toMatchObject({ count: 3, noChecksum: 3 });
  });

  it("gagal sebagian lalu diulang sampai lengkap; laporan tidak memuat XML mentah", async () => {
    failPutOnce = "uploads/b.jpg";
    const r = await migrate(store, { dir });
    expect(r).toMatchObject({ moved: { count: 2 }, failed: { count: 1 } });
    expect(r.failed.items[0]).toEqual({
      name: "b.jpg",
      reason: "PUT: 500 InternalError",
    });
    const r2 = await migrate(store, { dir });
    expect(r2).toMatchObject({
      moved: { count: 1 },
      skipped: { count: 2 },
      failed: { count: 0 },
    });
  });

  it("dihentikan di tengah: sisa dilaporkan belum diproses, ulang melanjutkan", async () => {
    let n = 0;
    const r = await migrate(store, {
      dir,
      concurrency: 1,
      stopped: () => n++ >= 1,
    });
    expect(r.moved.count).toBe(1);
    expect(r.notProcessed).toBe(2);
    const r2 = await migrate(store, { dir });
    expect(r2).toMatchObject({
      moved: { count: 2 },
      skipped: { count: 1 },
      notProcessed: 0,
    });
  });

  it('403 dari bucket dihitung denied (dry-run tidak boleh tampak "aman" bila izin salah)', async () => {
    writeFileSync(join(dir, "deny-f.wav"), "F");
    const r = await migrate(store, { dir, prefix: "deny-", dryRun: true });
    expect(r.denied).toBe(1);
  });

  it("selfCheck: PUT/HEAD/GET/DELETE lalu tidak meninggalkan objek", async () => {
    const r = await selfCheck(store, "t1");
    expect(r).toEqual({
      ok: true,
      steps: ["PUT: ok", "HEAD: ok", "GET: ok", "DELETE: ok"],
    });
    expect([...objs.keys()].filter((k) => k.startsWith("_preflight/"))).toEqual(
      [],
    );
    expect(calls[0]).toBe("PUT _preflight/t1");
  });

  it("selfCheck gagal jelas bila bucket menolak (tanpa bocor URL/kredensial)", async () => {
    failPutOnce = "_preflight/t2";
    const r = await selfCheck(store, "t2");
    expect(r.ok).toBe(false);
    expect(r.steps[0]).toBe("PUT: GAGAL (PUT: 500 InternalError)");
    expect(JSON.stringify(r)).not.toMatch(/SK|AK|127\.0\.0\.1/);
  });

  it("avatar dikecualikan (exclude) dan dihitung avatars_skipped; tidak ada PUT untuknya", async () => {
    const r = await migrate(store, { dir, exclude: new Set(["b.jpg"]) });
    expect(r).toMatchObject({
      avatars_skipped: 1,
      moved: { count: 2 },
      scanned: 2,
    });
    expect(objs.has("uploads/b.jpg")).toBe(false);
    expect(calls.some((c) => c.includes("b.jpg"))).toBe(false);
  });

  it("--overwrite: dry-run menghitung yang akan ditimpa tanpa PUT; nyata menimpa & melapor overwritten", async () => {
    objs.set("uploads/a.wav", { body: Buffer.from("ZZZZ"), ct: "audio/wav" });
    const d = await migrate(store, { dir, dryRun: true, overwrite: true });
    expect(d.overwritten).toEqual({ count: 1, bytes: 4 });
    expect(calls.some((c) => c.startsWith("PUT"))).toBe(false);
    const r = await migrate(store, { dir, overwrite: true });
    expect(r).toMatchObject({
      overwritten: { count: 1 },
      moved: { count: 2 },
      failed: { count: 0 },
      notProcessed: 0,
    });
    expect(objs.get("uploads/a.wav")!.body.toString()).toBe("AAAA");
  });

  it("nama berkas aneh (spasi, #, %20) melewati adapter/SigV4 dengan benar", async () => {
    writeFileSync(join(dir, "a b#c%20.mp3"), "XYZ");
    const r = await migrate(store, { dir, prefix: "a b" });
    expect(r).toMatchObject({ moved: { count: 1 }, failed: { count: 0 } });
    expect(objs.get("uploads/a b#c%20.mp3")!.body.toString()).toBe("XYZ");
    expect((await migrate(store, { dir, prefix: "a b" })).skipped.count).toBe(
      1,
    );
  });

  it("checkEndpoint: https wajib, loopback boleh, userinfo ditolak, --allow-insecure", () => {
    expect(checkEndpoint("E", "https://x.example")).toBeNull();
    expect(checkEndpoint("E", "http://127.0.0.1:9000")).toBeNull();
    expect(checkEndpoint("E", "http://localhost:9000")).toBeNull();
    expect(checkEndpoint("E", "http://[::1]:9000")).toBeNull();
    expect(checkEndpoint("E", "http://s3.example")).toMatch(/https/);
    expect(checkEndpoint("E", "http://s3.example", true)).toBeNull();
    expect(checkEndpoint("E", "ftp://s3.example", true)).toMatch(/https/);
    expect(checkEndpoint("E", "https://user:pw@s3.example")).toMatch(
      /userinfo/,
    );
    expect(checkEndpoint("E", "bukan url")).toMatch(/valid/);
    expect(checkEndpoint("E", undefined)).toBeNull();
    expect(checkEndpoint("E", "http://localhost.evil.example")).toMatch(
      /https/,
    );
  });

  it("scrub & printable", () => {
    expect(scrub("connect ECONNREFUSED 10.1.2.3:9000")).toBe(
      "connect ECONNREFUSED <host>",
    );
    expect(scrub("getaddrinfo ENOTFOUND bucket.s3.example")).toBe(
      "getaddrinfo ENOTFOUND <host>",
    );
    expect(printable("a\x1b[31mb\n.wav")).toBe("a?[31mb?.wav");
  });
});
