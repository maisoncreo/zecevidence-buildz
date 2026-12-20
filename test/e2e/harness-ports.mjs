// DEF-18: shared port handling for the browser harnesses.
// Ports are asked from the operating system (bind to port 0), so two harnesses cannot share a number, and a port
// still held by an earlier run is never reused. Chrome readiness fails loudly: it never continues silently.
import { createServer } from "node:net";

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Waits for the Chrome DevTools endpoint. Throws with the port number if Chrome does not answer in time. */
export async function waitChrome(port, tries = 80) {
  for (let i = 0; i < tries; i++) {
    try { const r = await fetch(`http://127.0.0.1:${port}/json/version`); if (r.ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Chrome DevTools did not answer on port ${port} within ${(tries * 250) / 1000} s`);
}
