import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { safePath, server } from "../server.mjs";

const root = path.dirname(fileURLToPath(new URL("../server.mjs", import.meta.url)));
const resolved = (urlPath) => safePath(urlPath) && path.relative(root, safePath(urlPath));

test("safePath serves the site's own pages and asset directories", () => {
  assert.equal(resolved("/"), "index.html");
  assert.equal(resolved("/browse.html"), "browse.html");
  assert.equal(resolved("/styles.css"), "styles.css");
  assert.equal(resolved("/data/media.json"), path.join("data", "media.json"));
  assert.equal(resolved("/public/covers/x.webp"), path.join("public", "covers", "x.webp"));
  assert.equal(resolved("/lib/routes.js"), path.join("lib", "routes.js"));
});

test("safePath refuses dotfiles, source files and undeclared directories", () => {
  assert.equal(safePath("/.git/config"), null);
  assert.equal(safePath("/.env"), null);
  assert.equal(safePath("/server.mjs"), null);
  assert.equal(safePath("/package.json"), null);
  assert.equal(safePath("/scripts/build-library.mjs"), null);
  assert.equal(safePath("/docs/x.md"), null);
  assert.equal(safePath("/node_modules/sharp/package.json"), null);
});

test("safePath refuses traversal, including through the URL encoding", () => {
  assert.equal(safePath("/../etc/passwd"), null);
  assert.equal(safePath("/public/../../etc/passwd"), null);
  // %2e%2e 解码后才现出原形，所以判定必须发生在 decodeURIComponent 之后。
  assert.equal(safePath("/%2e%2e/etc/passwd"), null);
  assert.equal(safePath("/public/%2e%2e/%2e%2e/server.mjs"), null);
});

test("safePath ignores the query string that cache-busting appends", () => {
  assert.equal(resolved("/lib/routes.js?v=7"), path.join("lib", "routes.js"));
  assert.equal(resolved("/?v=7"), "index.html");
});

test("safePath rejects a bare allowed directory with no file under it", () => {
  assert.equal(safePath("/public"), null);
  assert.equal(safePath("/lib"), null);
  assert.equal(safePath("/data"), null);
});

async function withServer(run) {
  const instance = server.listen(0);
  await new Promise((resolve) => instance.once("listening", resolve));
  try {
    await run(`http://127.0.0.1:${instance.address().port}`);
  } finally {
    await new Promise((resolve) => instance.close(resolve));
  }
}

test("文本资源在客户端声明 gzip 时压缩返回", async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/styles.css`, { headers: { "accept-encoding": "gzip" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-encoding"), "gzip");
    assert.equal(response.headers.get("vary"), "Accept-Encoding");
    // fetch 会自动解压，正文仍应是完整 CSS。
    assert.ok((await response.text()).includes("@font-face"));
  });
});

test("已压缩的二进制资源不再 gzip", async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/public/fonts/space-mono-regular.woff2`);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-encoding"), null);
  });
});

test("命中 If-None-Match 时返回 304 且不带响应体", async () => {
  await withServer(async (base) => {
    const first = await fetch(`${base}/styles.css`);
    const etag = first.headers.get("etag");
    assert.ok(etag && etag.startsWith('W/"'), "响应应带弱 ETag");
    const second = await fetch(`${base}/styles.css`, { headers: { "if-none-match": etag } });
    assert.equal(second.status, 304);
    assert.equal(await second.text(), "");
  });
});

test("build fonts stay private behind the static allowlist", async () => {
  await withServer(async (base) => {
    for (const asset of ["/assets/fonts/lxgw-wenkai-regular.ttf", "/assets/fonts/OFL.txt"]) {
      assert.equal((await fetch(`${base}${asset}`)).status, 404);
    }
  });
});

test("文本资源在客户端声明 br 时优先返回 Brotli 且带 Content-Length", async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/styles.css`, { headers: { "accept-encoding": "br, gzip" } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-encoding"), "br");
    assert.equal(response.headers.get("vary"), "Accept-Encoding");
    assert.ok(Number(response.headers.get("content-length")) > 0);
    assert.ok((await response.text()).includes("@font-face"));
  });
});

test("HEAD 请求返回响应头与 Content-Length 且不带响应体", async () => {
  await withServer(async (base) => {
    const response = await fetch(`${base}/styles.css`, { method: "HEAD" });
    assert.equal(response.status, 200);
    assert.ok(Number(response.headers.get("content-length")) > 0);
    assert.equal(await response.text(), "");
  });
});

test("未带版本号的可变资源使用 no-cache，带 ?v= 版本号与内容哈希封面长期 immutable 缓存", async () => {
  const records = JSON.parse(await readFile(new URL("../data/media.json", import.meta.url), "utf8"));
  await withServer(async (base) => {
    for (const asset of ["/app.js", "/styles.css", "/public/fonts/lxgw-wenkai-subset.woff2"]) {
      const response = await fetch(`${base}${asset}`);
      assert.equal(response.status, 200, asset);
      assert.equal(response.headers.get("cache-control"), "public, no-cache", asset);
    }
    for (const asset of ["/app.js?v=26", "/styles.css?v=26", "/public/fonts/lxgw-wenkai-subset.woff2?v=26", "/public/fonts/space-mono-regular.woff2", `/${records[0].cover}`]) {
      const response = await fetch(`${base}${asset}`);
      assert.equal(response.status, 200, asset);
      assert.equal(response.headers.get("cache-control"), "public, max-age=31536000, immutable", asset);
    }
    for (const asset of ["/data/media.json", "/data/book.json", "/data/film.json", "/data/music.json"]) {
      const response = await fetch(`${base}${asset}`);
      assert.equal(response.status, 200, asset);
      assert.equal(response.headers.get("cache-control"), "public, max-age=60, must-revalidate", asset);
    }
  });
});

test("JS no-cache still honors ETag validation", async () => {
  await withServer(async (base) => {
    const first = await fetch(`${base}/app.js`);
    const etag = first.headers.get("etag");
    assert.equal(first.headers.get("cache-control"), "public, no-cache");
    assert.ok(etag);
    const second = await fetch(`${base}/app.js`, { headers: { "if-none-match": etag } });
    assert.equal(second.status, 304);
    assert.equal(second.headers.get("cache-control"), "public, no-cache");
    assert.equal(await second.text(), "");
  });
});
