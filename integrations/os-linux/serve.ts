// This process receives only the public identity, an optional static UI and its own socket directory.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname } from "node:path";

const { runtimeId, success } = JSON.parse(readFileSync("/public.json", "utf8"));
if (success !== true || typeof runtimeId !== "string" || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(runtimeId)) {
  throw new Error("Missing runtime identity");
}
const headers = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; worker-src 'none'",
};
const types = new Map([
  [".js", "text/javascript"],
  [".css", "text/css"],
  [".svg", "image/svg+xml"],
  [".woff2", "font/woff2"],
  [".png", "image/png"],
  [".webp", "image/webp"],
]);
const files = new Map<string, Blob>();
function load(path: string, type: string) {
  const source = "/web" + path;
  if (!lstatSync(source).isFile()) throw new Error("Expected a regular asset");
  files.set(path === "/index.html" ? "/" : path, new Blob([readFileSync(source)], { type }));
}
if (lstatSync("/web", { throwIfNoEntry: false })) {
  load("/index.html", "text/html; charset=utf-8");
  for (const dir of ["", "/assets"]) {
    if (!lstatSync("/web" + dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const name of readdirSync("/web" + dir)) {
      const type = types.get(extname(name));
      if (type && /^[a-zA-Z0-9_-]+\.[a-z0-9]+$/.test(name)) load(dir + "/" + name, type);
    }
  }
}
const authority = "127.0.0.1:17413";
process.umask(0o077);
Bun.serve({
  unix: "/run/os/os.sock",
  maxRequestBodySize: 1024,
  fetch(request) {
    const error = (status: number, reason: string) => Response.json({ reason }, { status, headers });
    const origin = request.headers.get("origin");
    if (request.headers.get("host") !== authority || (origin && origin !== "http://" + authority)) {
      return error(403, "INVALID_ORIGIN");
    }
    const path = new URL(request.url).pathname;
    if (request.method !== "GET") return error(403, "NO_HUMAN_ACCESS");
    if (path === "/installation") {
      return Response.json({ runtimeId, ui: files.has("/"), chat: false }, { headers });
    }
    if (path === "/" && !files.has("/")) return error(503, "UI_REQUIRED");
    const file = files.get(path);
    return file ? new Response(file, { headers }) : error(404, "NOT_FOUND");
  },
});
