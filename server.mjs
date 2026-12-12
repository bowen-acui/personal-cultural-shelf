import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, createBrotliCompress, createGzip, gzip } from "node:zlib";

const gzipAsync = promisify(gzip);
const brotliAsync = promisify(brotliCompress);

const root = path.dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT || 4173);
const mime = { ".css": "text/css; charset=utf-8", ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8", ".png": "image/png", ".svg": "image/svg+xml", ".ttf": "font/ttf", ".webp": "image/webp", ".woff2": "font/woff2" };
// webp/woff2/png 自身已压缩，再压缩只浪费 CPU；只压文本类。
const compressible = new Set([".html", ".css", ".js", ".json", ".svg", ".txt", ".xml"]);
const MAX_CACHE_BYTES = 512 * 1024;
const MAX_CACHE_ENTRIES = 64;
const textCache = new Map();

// 只放行站点真正要发的资源：根目录静态页 + public/lib/data 三个目录。
// 其余（server.mjs、scripts/、docs/、.git/、node_modules/）一律当 404。
export function safePath(urlPath) {
  const decoded = decodeURIComponent(urlPath.split("?")[0]);
  if (decoded.split("/").some((part) => part.startsWith("."))) return null;
  const candidate = path.resolve(root, `.${decoded === "/" ? "/index.html" : decoded}`);
  if (!candidate.startsWith(root + path.sep)) return null;
  const relative = path.relative(root, candidate);
  const [head] = relative.split(path.sep);
  const topLevelFile = !relative.includes(path.sep) && /\.(html|css|js|png|svg|txt|xml)$/.test(relative);
  const allowedDirectory = ["public", "lib", "data"].includes(head) && relative.includes(path.sep);
  return topLevelFile || allowedDirectory ? candidate : null;
}

function hasVersionQuery(urlString) {
  const queryIndex = urlString.indexOf("?");
  if (queryIndex === -1) return false;
  return /(?:^|&)v=[^&]+/.test(urlString.slice(queryIndex + 1));
}

function cacheControl(file, versioned) {
  const relative = path.relative(root, file);
  if (relative === path.join("public", "fonts", "lxgw-wenkai-subset.woff2")) {
    return versioned ? "public, max-age=31536000, immutable" : "public, no-cache";
  }
  if (relative.startsWith(path.join("public", "covers")) || relative.startsWith(path.join("public", "fonts"))) {
    return "public, max-age=31536000, immutable";
  }
  if (relative.startsWith(`data${path.sep}`) && relative.endsWith(".json")) {
    return "public, max-age=60, must-revalidate";
  }
  if ([".css", ".js"].includes(path.extname(file).toLowerCase())) {
    return versioned ? "public, max-age=31536000, immutable" : "public, no-cache";
  }
  return "public, max-age=300";
}

function negotiateEncoding(acceptEncoding) {
  if (!acceptEncoding) return null;
  if (/\bbr\b/.test(acceptEncoding)) return "br";
  if (/\bgzip\b/.test(acceptEncoding)) return "gzip";
  return null;
}

async function getCachedPayload(file, stats, encoding) {
  const key = `${file}:${stats.mtimeMs}:${stats.size}:${encoding || "identity"}`;
  const existing = textCache.get(key);
  if (existing) return existing;
  const raw = await readFile(file);
  let payload = raw;
  if (encoding === "br") {
    payload = await brotliAsync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } });
  } else if (encoding === "gzip") {
    payload = await gzipAsync(raw);
  }
  if (textCache.size >= MAX_CACHE_ENTRIES) {
    textCache.delete(textCache.keys().next().value);
  }
  textCache.set(key, payload);
  return payload;
}

export const server = http.createServer(async (request, response) => {
  try {
    const method = request.method || "GET";
    if (method !== "GET" && method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    const rawUrl = request.url || "/";
    const requested = decodeURIComponent(rawUrl.split("?")[0]);
    let file = safePath(rawUrl) ?? path.join(root, "404.html");
    let stats;
    try {
      stats = await stat(file);
      if (!stats.isFile()) throw new Error("not a file");
    } catch {
      file = path.join(root, "404.html");
      stats = await stat(file);
    }
    const status = path.basename(file) === "404.html" && requested !== "/404.html" ? 404 : 200;
    const extension = path.extname(file).toLowerCase();
    const versioned = status === 200 && hasVersionQuery(rawUrl);
    const etag = `W/"${stats.size.toString(16)}-${Math.trunc(stats.mtimeMs).toString(16)}"`;
    const headers = {
      "Cache-Control": cacheControl(file, versioned),
      "Content-Type": mime[extension] || "application/octet-stream",
      ETag: etag,
    };
    if (status === 200 && request.headers["if-none-match"] === etag) {
      response.writeHead(304, headers);
      response.end();
      return;
    }
    if (compressible.has(extension)) {
      headers.Vary = "Accept-Encoding";
      const encoding = negotiateEncoding(request.headers["accept-encoding"] || "");
      if (stats.size <= MAX_CACHE_BYTES) {
        const payload = await getCachedPayload(file, stats, encoding);
        if (encoding) headers["Content-Encoding"] = encoding;
        headers["Content-Length"] = String(payload.length);
        response.writeHead(status, headers);
        response.end(method === "HEAD" ? undefined : payload);
        return;
      }
      if (encoding) {
        headers["Content-Encoding"] = encoding;
        response.writeHead(status, headers);
        if (method === "HEAD") {
          response.end();
          return;
        }
        const compressor = encoding === "br"
          ? createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } })
          : createGzip();
        await pipeline(createReadStream(file), compressor, response).catch(() => {});
        return;
      }
    }
    headers["Content-Length"] = String(stats.size);
    response.writeHead(status, headers);
    if (method === "HEAD") {
      response.end();
      return;
    }
    await pipeline(createReadStream(file), response).catch(() => {});
  } catch {
    if (!response.headersSent) response.writeHead(500).end("Server error");
    else response.destroy();
  }
});

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  server.listen(port, "0.0.0.0", () => console.log(`Personal cultural shelf listening on ${port}`));
}
