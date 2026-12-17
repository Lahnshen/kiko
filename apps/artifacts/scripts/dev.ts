import { existsSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = resolve(APP_ROOT, "dist");
const PORT = Number(process.env.PORT ?? 5179);

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".wasm": "application/wasm",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
};

const rebuild = Bun.spawnSync(["bun", "scripts/build.ts"], {
  cwd: APP_ROOT,
  stdout: "inherit",
  stderr: "inherit",
});
if (rebuild.exitCode !== 0) process.exit(rebuild.exitCode ?? 1);

const server = Bun.serve({
  port: PORT,
  fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return Response.json({ ok: true, service: "kiko-artifacts-dev", port: PORT });
    }
    const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    const candidate = resolve(DIST, rel);
    const target =
      candidate.startsWith(DIST) && existsSync(candidate) && statSync(candidate).isFile()
        ? candidate
        : join(DIST, "index.html");
    const type = MIME[extname(target)] ?? "application/octet-stream";
    return new Response(Bun.file(target), {
      headers: { "content-type": type, "cache-control": "no-store" },
    });
  },
});

console.log(`Kiko Artifacts workbench running at http://127.0.0.1:${server.port}`);
