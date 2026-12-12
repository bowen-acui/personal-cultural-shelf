import test from "node:test";
import assert from "node:assert/strict";
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

async function assertModuleGraphVersions(root, entries) {
  const pending = entries.map((entry) => new URL(entry, root));
  const visited = new Set();
  const versions = [];
  while (pending.length) {
    const moduleUrl = pending.pop();
    const modulePath = moduleUrl.pathname;
    if (visited.has(modulePath)) continue;
    visited.add(modulePath);
    const source = await readFile(moduleUrl, "utf8");
    for (const match of source.matchAll(/\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^'"]+)["']/g)) {
      const specifier = match[1];
      if (!specifier.startsWith(".")) continue;
      const dependency = new URL(specifier, moduleUrl);
      if (!dependency.pathname.endsWith(".js")) continue;
      const version = dependency.searchParams.get("v");
      assert.ok(version, `${path.relative(new URL(".", root).pathname, dependency.pathname)} has an unversioned module import`);
      versions.push(version);
      pending.push(dependency);
    }
  }
  return versions;
}

// 这里只断言「发布出去的东西」：HTML 结构、隐私边界、CSS 令牌约定。
// 不要断言 app.js 的源码文本（函数名、事件绑定写法、缓动曲线数值）——
// 那种用例改一行就红，却抓不到任何真 bug。行为覆盖该由 DOM 测试承担。
test("site shell exposes the media shelves and reference interactions", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");

  assert.match(html, /阿崔的精神地图/);
  assert.match(html, /data-type="book"/);
  assert.match(html, /href="film\.html">影/);
  assert.match(html, /href="music\.html">音/);
  // 三种排布合成一个循环键，移动端才塞得下：断言只剩一个排布控件，且旧的并列按钮没有残留。
  assert.match(html, /data-action="layout"/);
  assert.doesNotMatch(html, /data-mode=|data-action="shake"/);
  assert.match(html, /data-action="filter"/);
  assert.match(html, /data-action="share"/);
  assert.match(html, /href="browse\.html"/);
  assert.doesNotMatch(html, /ISBN|出版社|重点摘抄|阅读天数|评分/);
});

test("browse, film, music and about pages exist", async () => {
  const pages = await Promise.all(
    ["browse", "about", "film", "music"].map((name) =>
      readFile(new URL(`../${name}.html`, import.meta.url), "utf8"),
    ),
  );
  assert.ok(pages.every((page) => page.includes("阿崔的精神地图")));
});

test("public pages expose local identity assets", async () => {
  const pages = await Promise.all(["index", "film", "music", "browse", "about", "404"].map((name) => readFile(new URL(`../${name}.html`, import.meta.url), "utf8")));
  assert.ok(pages.every((page) => page.includes('rel="icon" href="public/favicon.svg"')));
  assert.ok(pages.slice(0, 5).every((page) => page.includes("og:title")));
  assert.ok(pages.every((page) => page.includes("og:image") && page.includes("avatar.png")));
  assert.ok(pages.every((page) => page.includes('rel="apple-touch-icon" href="public/avatar.png"')));
  assert.ok(pages.slice(0, 5).every((page) => page.includes('name="twitter:image"')));
  await access(new URL("../public/favicon.svg", import.meta.url));
  await access(new URL("../public/avatar.png", import.meta.url));
  assert.match(await readFile(new URL("../404.html", import.meta.url), "utf8"), /返回陈列/);
});

test("release-sensitive HTML, JS, and CSS assets share one cache version", async () => {
  const root = process.env.CACHE_VERSION_ROOT
    ? pathToFileURL(`${path.resolve(process.env.CACHE_VERSION_ROOT)}${path.sep}`)
    : new URL("../", import.meta.url);
  const pageNames = ["index", "film", "music", "browse", "about", "404"];
  const pages = await Promise.all(pageNames.map((name) => readFile(new URL(`${name}.html`, root), "utf8")));
  const modules = await Promise.all(["app.js", "catalog-page.js"].map((name) => readFile(new URL(name, root), "utf8")));
  const styles = await readFile(new URL("styles.css", root), "utf8");
  const versions = [];

  for (const [index, page] of pages.entries()) {
    const references = [...page.matchAll(/(?:href|src)="(?:styles|shelf|pages|app|catalog-page)\.(?:css|js)(?:\?v=(\d+))?"/g)];
    assert.ok(references.length > 0, `${pageNames[index]}.html has no release-sensitive asset references`);
    for (const reference of references) {
      assert.ok(reference[1], `${pageNames[index]}.html has an unversioned release-sensitive asset`);
      versions.push(reference[1]);
    }
  }
  for (const [index, module] of modules.entries()) {
    const imports = [...module.matchAll(/from "\.\/lib\/[^"?]+\.js(?:\?v=(\d+))?"/g)];
    assert.ok(imports.length > 0, `${["app.js", "catalog-page.js"][index]} has no lib imports`);
    for (const imported of imports) {
      assert.ok(imported[1], `${["app.js", "catalog-page.js"][index]} has an unversioned lib import`);
      versions.push(imported[1]);
    }
  }
  versions.push(...await assertModuleGraphVersions(root, ["app.js", "catalog-page.js"]));
  const wenKai = styles.match(/url\("public\/fonts\/lxgw-wenkai-subset\.woff2(?:\?v=(\d+))?"\)/);
  assert.ok(wenKai?.[1], "styles.css has an unversioned WenKai font URL");
  versions.push(wenKai[1]);
  assert.equal(new Set(versions).size, 1, `cache versions differ: ${[...new Set(versions)].join(", ")}`);
});

test("recursive module version check catches an unversioned indirect dependency", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "shelf-module-versions-"));
  const root = pathToFileURL(`${directory}${path.sep}`);
  try {
    await mkdir(path.join(directory, "lib"));
    await writeFile(path.join(directory, "app.js"), 'import "./lib/first.js?v=23";\n');
    await writeFile(path.join(directory, "lib/first.js"), 'export { value } from "./second.js";\n');
    await writeFile(path.join(directory, "lib/second.js"), "export const value = 1;\n");
    await assert.rejects(assertModuleGraphVersions(root, ["app.js"]), /unversioned module import/);
    await writeFile(path.join(directory, "lib/second.js"), 'export const value = 1;\nimport "./third.js?v=23";\n');
    await writeFile(path.join(directory, "lib/first.js"), 'export { value } from "./second.js?v=23";\n');
    await writeFile(path.join(directory, "lib/third.js"), "export const marker = true;\n");
    assert.deepEqual(await assertModuleGraphVersions(root, ["app.js"]), ["23", "23", "23"]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("every page tints the mobile address bar the same paper color", async () => {
  const names = ["index", "film", "music", "browse", "about", "404"];
  const pages = await Promise.all(names.map((name) => readFile(new URL(`../${name}.html`, import.meta.url), "utf8")));
  for (const [index, page] of pages.entries()) {
    assert.match(page, /<meta name="theme-color" content="#e8e2d8">/, `${names[index]}.html 缺 theme-color 或取值不一致`);
  }
});

test("pages that render the shelf preload the media data", async () => {
  const expected = [
    ["index", "data/book.json"],
    ["film", "data/film.json"],
    ["music", "data/music.json"],
    ["browse", "data/media.json"],
  ];
  for (const [name, dataPath] of expected) {
    const page = await readFile(new URL(`../${name}.html`, import.meta.url), "utf8");
    assert.ok(
      page.includes(`<link rel="preload" href="${dataPath}" as="fetch"`),
      `${name}.html 缺 ${dataPath} preload`,
    );
  }
  // about/404 不加载数据文件，预载了反而是浪费请求。
  for (const name of ["about", "404"]) {
    assert.doesNotMatch(await readFile(new URL(`../${name}.html`, import.meta.url), "utf8"), /rel="preload" href="data\/[^"]+\.json"/);
  }
});

test("styles use the documented token and layer scale", async () => {
  const styles = await Promise.all(["styles", "shelf", "pages"].map((name) => readFile(new URL(`../${name}.css`, import.meta.url), "utf8")));
  const css = styles.join("\n");
  assert.doesNotMatch(css, /z-index:(?:8000|9999|10000|10001|10002|10003)/);
  assert.doesNotMatch(css, /--muted:|--line:/);
  assert.match(css, /--ink-muted:/);
  assert.match(css, /--paper-line:/);
  assert.match(css, /--layer-controls:/);
});

test("shelf pages expose synchronized metadata and keyboard entry points", async () => {
  const pages = await Promise.all(["index", "film", "music", "browse", "about"].map((name) => readFile(new URL(`../${name}.html`, import.meta.url), "utf8")));
  assert.ok(pages.every((page) => page.includes('class="skip-link"')));
  assert.ok(pages.every((page) => page.includes('meta name="description"')));
  // 循环键的按钮文字就是当前排布，屏幕阅读器靠 aria-label 知道「点一下会换」。
  assert.match(pages[0], /<button data-action="layout" type="button" aria-label="当前排布：散落，点击换下一种" disabled>散落<\/button>/);
  assert.match(pages[0], /aria-labelledby="poster-title"/);
  assert.match(pages[0], /id="work-dialog"/);
});

test("shelf controls use one continuous rhythm with count and catalog", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");

  assert.match(html, /class="control-stat"/);
  // 分组交给间距节奏，竖线元素不该再回来——它只是给 DOM 加噪音。
  assert.doesNotMatch(html, /control-divider/);
  assert.match(html, /class="control-catalog" href="browse\.html">目录 →<\/a>/);
  assert.doesNotMatch(html, /control-destination/);
});

test("component styles consume color tokens instead of raw hex values", async () => {
  const styles = await Promise.all(["styles", "shelf", "pages"].map((name) => readFile(new URL(`../${name}.css`, import.meta.url), "utf8")));
  const componentCss = styles.join("\n").replace(/:root\s*\{[^}]+\}/, "");

  assert.doesNotMatch(componentCss, /#[0-9a-fA-F]{3,8}\b/);
});
