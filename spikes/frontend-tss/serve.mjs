// TanStack Start builds a request handler, not a server. This is the smallest Node server around it:
// files from dist/client, everything else to the handler. Production would use a hosting adapter or
// something more careful than this. PORT sets the port.
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";
import handler from "./dist/server/server.js";

const root = fileURLToPath(new URL("./dist/client", import.meta.url));
const types = { ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
  const file = normalize(join(root, decodeURIComponent(url.pathname)));
  if (file.startsWith(root) && existsSync(file) && statSync(file).isFile()) {
    // Compressed like react-router-serve does, so the two are compared fairly on a slow network.
    const gzip = /gzip/.test(req.headers["accept-encoding"] ?? "");
    res.writeHead(200, {
      "content-type": types[extname(file)] ?? "application/octet-stream",
      "cache-control": "public, max-age=31536000, immutable",
      ...(gzip ? { "content-encoding": "gzip", vary: "accept-encoding" } : {}),
    });
    const stream = createReadStream(file);
    if (gzip) stream.pipe(createGzip()).pipe(res);
    else stream.pipe(res);
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = chunks.length > 0 && req.method !== "GET" && req.method !== "HEAD" ? Buffer.concat(chunks) : undefined;
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) if (typeof value === "string") headers.set(name, value);
  const response = await handler.fetch(new Request(url, { method: req.method, headers, body }));
  const gzip = /gzip/.test(req.headers["accept-encoding"] ?? "") && /text|json|javascript/.test(response.headers.get("content-type") ?? "");
  const out = Object.fromEntries(response.headers);
  if (gzip) Object.assign(out, { "content-encoding": "gzip", vary: "accept-encoding" });
  delete out["content-length"];
  res.writeHead(response.status, out);
  const sink = gzip ? createGzip() : null;
  if (sink) sink.pipe(res);
  const target = sink ?? res;
  if (response.body) for await (const chunk of response.body) target.write(chunk);
  target.end();
}).listen(Number(process.env.PORT ?? 3102), "127.0.0.1");
