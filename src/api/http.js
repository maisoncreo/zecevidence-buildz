// Node http adapter around the pure router. Loopback only; Host and Origin are checked
// (DNS rebinding and cross-site POST defence); bodies are size-limited; static files come from an allowlist.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { toErrorResponse } from "./app.js";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "web");
const STATIC = Object.freeze({
  "/": ["index.html", "text/html; charset=utf-8"],
  "/index.html": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
  // The standalone verifier carries its own strict CSP (by hash). Its exact policy is sent as the header.
  "/verifier.html": ["verifier/zecevidence-verifier.html", "text/html; charset=utf-8", "own-csp"],
});
const MAX_BODY = 256 * 1024;
const SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};

export function createHttpServer({ app, port, host = "127.0.0.1" }) {
  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  const allowedOrigins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);

  return createServer(async (req, res) => {
    const send = (status, payload, extra = {}) => {
      const headers = { ...SECURITY_HEADERS, "x-zecevidence-mode": app.mode, ...extra };
      if (payload && payload.text !== undefined) {
        res.writeHead(status, { ...headers, "content-type": payload.contentType });
        res.end(payload.text);
        return;
      }
      res.writeHead(status, { ...headers, "content-type": "application/json; charset=utf-8" });
      res.end(payload === undefined ? "" : JSON.stringify(payload));
    };
    try {
      if (!allowedHosts.has(req.headers.host ?? "")) return send(421, { error: { code: "bad_host", message: "only loopback hosts are served" } });
      const url = new URL(req.url, `http://127.0.0.1:${port}`);
      const origin = req.headers.origin;
      if (origin !== undefined && !allowedOrigins.has(origin)) return send(403, { error: { code: "bad_origin", message: "cross-origin request refused" } });

      if (req.method === "GET" && STATIC[url.pathname]) {
        const [file, type, mode] = STATIC[url.pathname];
        const bytes = readFileSync(join(WEB_DIR, file));
        const headers = { ...SECURITY_HEADERS, "content-type": type };
        if (mode === "own-csp") {
          const m = bytes.toString("utf8").match(/Content-Security-Policy" content="([^"]+)"/);
          if (!m) return send(500, { error: { code: "verifier_missing_policy", message: "verifier policy missing" } });
          headers["content-security-policy"] = m[1];
        }
        res.writeHead(200, headers);
        return res.end(bytes);
      }
      if (!url.pathname.startsWith("/api/v1")) return send(404, { error: { code: "not_found", message: "unknown path" } });

      let body;
      if (req.method === "POST" || req.method === "PUT") {
        const raw = await readBody(req, MAX_BODY);
        if (raw === null) return send(413, { error: { code: "body_too_large", message: "request body exceeds 256 KiB" } });
        if (raw.length) {
          const type = (req.headers["content-type"] ?? "").split(";")[0].trim();
          if (type !== "application/json") return send(415, { error: { code: "unsupported_media_type", message: "application/json required" } });
          try {
            body = JSON.parse(raw);
          } catch {
            return send(400, { error: { code: "invalid_json", message: "body is not valid JSON" } });
          }
        } else {
          body = {};
        }
      }
      const out = await app.handle({ method: req.method, path: url.pathname, body, headers: req.headers, query: Object.fromEntries(url.searchParams) });
      if (out.status === undefined) return send(500, { error: { code: "internal_error", message: "internal error" } });
      if (out.text !== undefined) return send(out.status, { text: out.text, contentType: out.contentType });
      const extra = {};
      if (url.pathname.endsWith("/pack") && req.method === "GET" && out.status === 200) {
        extra["content-disposition"] = `attachment; filename="zecevidence-${out.body.mode}-pack.json"`;
      }
      if (out.replayed) extra["idempotent-replayed"] = "true";
      return send(out.status, out.body, extra);
    } catch (err) {
      if (res.headersSent) { res.end(); return; }
      const out = toErrorResponse(err);
      return send(out.status, out.body);
    }
  });
}

function readBody(req, max) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > max) { req.destroy(); resolveBody(null); return; }
      chunks.push(c);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
