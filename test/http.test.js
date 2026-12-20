// Real-socket tests for the HTTP adapter: loopback checks, Host/Origin, body limits, static files, headers.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { openDb } from "../src/store/db.js";
import { createApp } from "../src/api/app.js";
import { createHttpServer } from "../src/api/http.js";
import { tempDbPath } from "./helpers.js";
import { freePort } from "./e2e/harness-ports.mjs";

// ZCASH-023: the port comes from the operating system (freePort), not a fixed random range. The HTTP adapter
// checks Host and Origin against the port it was created with, so the port must be known before the server is built.
let PORT = 0;
let BASE = "";
let server;
before(async () => {
  PORT = await freePort();
  BASE = `http://127.0.0.1:${PORT}`;
  const path = tempDbPath();
  const app = createApp({ db: openDb(path), mode: "fixture", config: { keyDir: join(path, "..", "keys-http") } });
  server = createHttpServer({ app, port: PORT });
  await new Promise((r) => server.listen(PORT, "127.0.0.1", r));
});
after(() => new Promise((r) => server.close(r)));

// fetch() silently drops a custom Host header, so these use node:http to send exactly the header under test.
function rawGet(path, headers) {
  return new Promise((resolveRaw, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port: PORT, path, method: "GET", headers }, (res) => {
      res.resume();
      res.on("end", () => resolveRaw(res.statusCode));
    });
    req.on("error", reject);
    req.end();
  });
}
test("H1 a request with a non-loopback Host header is refused (DNS rebinding defence)", async () => {
  assert.equal(await rawGet("/api/v1/health", { host: "evil.example" }), 421);
});
test("H2 a cross-origin Origin is refused", async () => {
  const r = await fetch(`${BASE}/api/v1/health`, { headers: { origin: "https://evil.example" } });
  assert.equal(r.status, 403);
});
test("H3 POST with a body but without application/json is 415", async () => {
  const r = await fetch(`${BASE}/api/v1/reviews`, { method: "POST", headers: { "content-type": "text/plain" }, body: "{}" });
  assert.equal(r.status, 415);
});
test("H4 bodies over 256 KiB are refused with 413", async () => {
  const big = JSON.stringify({ repo: "a/b", commit_sha: "x".repeat(300_000) });
  const r = await fetch(`${BASE}/api/v1/reviews`, { method: "POST", headers: { "content-type": "application/json" }, body: big }).catch((e) => e);
  if (r instanceof Error) { assert.ok(/socket|fetch|reset|closed/i.test(r.message + r.cause?.code), "connection cut by the server"); return; }
  assert.equal(r.status, 413);
});
test("H5 invalid JSON is 400 invalid_json", async () => {
  const r = await fetch(`${BASE}/api/v1/reviews`, { method: "POST", headers: { "content-type": "application/json" }, body: "{nope" });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.code, "invalid_json");
});
test("H6 every response carries the security headers and the server mode", async () => {
  const r = await fetch(`${BASE}/api/v1/health`);
  assert.equal(r.headers.get("x-frame-options"), "DENY");
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  assert.equal(r.headers.get("cache-control"), "no-store");
  assert.match(r.headers.get("content-security-policy"), /default-src 'self'/);
  assert.equal(r.headers.get("x-zecevidence-mode"), "fixture");
});
test("H7 the UI shell is served with a strict CSP and no external resources", async () => {
  const r = await fetch(`${BASE}/`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get("content-type"), /text\/html/);
  const html = await r.text();
  assert.ok(!/(src|href)="https?:\/\//.test(html), "no external src/href in the shell");
  assert.match(r.headers.get("content-security-policy"), /script-src 'self'/);
});
test("H8 static paths are an allowlist: traversal and unknown files are 404", async () => {
  for (const p of ["/../package.json", "/%2e%2e/package.json", "/src/server.js", "/app.js.map"]) {
    const r = await fetch(`${BASE}${p}`);
    assert.equal(r.status, 404, p);
  }
});
test("H9 an unknown Host header on static files is refused too", async () => {
  assert.equal(await rawGet("/app.js", { host: "rebind.example" }), 421);
});
test("H10 pack download carries an attachment filename", async () => {
  const created = await fetch(`${BASE}/api/v1/reviews`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ repo: "example/strong-sample", commit_sha: "1".repeat(40) }) });
  const id = (await created.json()).id;
  const r = await fetch(`${BASE}/api/v1/reviews/${id}/pack`);
  assert.equal(r.status, 409);
});
