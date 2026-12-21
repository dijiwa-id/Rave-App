import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObjectStore } from "@rave/service-kit";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hydrate } from "./storage-hydrate.js";

const objs = new Map<string, Buffer>();
let corrupt = false;
let srv: http.Server;
let store: ObjectStore;

beforeAll(async () => {
  srv = http.createServer((req, res) => {
    const key = decodeURIComponent((req.url ?? "").split("?")[0]!.replace(/^\/bkt\//, ""));
    const o = objs.get(key);
    if (!o) return void res.writeHead(404).end();
    const etag = `"${createHash("md5").update(o).digest("hex")}"`;
    if (req.method === "HEAD") return void res.writeHead(200, { "content-length": o.length, etag }).end();
    // korupsi: isi beda dengan panjang sama
    res.writeHead(200, { "content-length": o.length, etag }).end(corrupt ? Buffer.alloc(o.length, 0) : o);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  store = new ObjectStore({
    endpoint: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
    bucket: "bkt",
    region: "auto",
    accessKeyId: "AK",
    secretAccessKey: "SK",
  });
});
afterAll(() => srv.close());

describe("storage-hydrate", () => {
  it("unduh yang hilang, lewati yang ada, laporkan hilang-di-keduanya; idempoten; tidak menimpa", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rave-hyd-"));
    objs.set("uploads/a.png", Buffer.from("AAAA"));
    objs.set("uploads/b.wav", Buffer.from("BBBBBB"));
    writeFileSync(join(dir, "ada.png"), "lokal");
    objs.set("uploads/ada.png", Buffer.from("beda-di-bucket"));
    const names = ["a.png", "b.wav", "ada.png", "hilang.png", "ofl-x.rofl", "../evil", "c.part"];
    const dry = await hydrate(store, { dir, names, dryRun: true });
    expect(dry.downloaded).toEqual({ count: 2, bytes: 10 });
    expect(existsSync(join(dir, "a.png"))).toBe(false);
    const r = await hydrate(store, { dir, names });
    expect(r).toMatchObject({ scanned: 4, present: 1, downloaded: { count: 2, bytes: 10 }, missingInBucket: ["hilang.png"], failed: [] });
    expect(readFileSync(join(dir, "a.png"), "utf8")).toBe("AAAA");
    expect(readFileSync(join(dir, "ada.png"), "utf8")).toBe("lokal"); // tidak ditimpa
    expect(readdirSync(dir).filter((f) => f.endsWith(".part"))).toEqual([]);
    const again = await hydrate(store, { dir, names });
    expect(again.downloaded.count).toBe(0);
    expect(again.present).toBe(3);
  });
  it("isi korup (MD5 ≠ ETag) → gagal, tidak ada berkas tertinggal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rave-hyd-"));
    objs.set("uploads/rusak.bin", Buffer.from("isi-asli"));
    corrupt = true;
    try {
      const r = await hydrate(store, { dir, names: ["rusak.bin"] });
      expect(r.failed).toHaveLength(1);
      expect(r.failed[0]!.reason).toMatch(/MD5/);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      corrupt = false;
    }
  });
});
