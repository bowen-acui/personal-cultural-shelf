import { chromium } from "playwright";
import { createHash } from "node:crypto";
import { server } from "../server.mjs";

await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await chromium.launch({ channel: process.env.CI ? undefined : "chrome" });
try {
  for (let run = 1; run <= Number(process.argv[2] ?? 5); run++) {
    for (const path of ["/", "/film.html", "/music.html", "/browse.html"]) {
      const mobile = path === "/film.html";
      const page = await browser.newPage({
        viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
        isMobile: mobile, hasTouch: mobile, deviceScaleFactor: mobile ? 3 : 1,
      });
      await page.goto(origin + path, { waitUntil: "domcontentloaded" });
      const catalog = path === "/browse.html";
      await page.waitForFunction((catalog) => catalog
        ? document.querySelectorAll(".catalog-card").length === Number(document.querySelector("#catalog-status").textContent.match(/\d+/)?.[0])
        : document.querySelector('#shelf-stage[aria-busy="false"] .media-object'), catalog);
      const metrics = await page.evaluate(async (catalog) => {
        const ready = Math.round(performance.now());
        const images = [...document.querySelectorAll(catalog ? ".catalog-card img" : ".media-object img")];
        const visible = catalog ? [] : images.filter((image) => image.getBoundingClientRect().top < innerHeight);
        if (!catalog) await Promise.all(visible.map((image) => image.decode()));
        const decoded = Math.round(performance.now());
        await document.fonts.ready;
        await new Promise((resolve) => setTimeout(resolve, 500));
        const resources = performance.getEntriesByType("resource");
        const geometry = images.map((image) => {
          const card = image.parentElement;
          return [image.alt, card.offsetLeft, card.offsetTop, card.offsetWidth, card.offsetHeight];
        });
        return { ready, decoded: catalog ? null : decoded, geometry,
          covers: resources.filter((item) => item.name.endsWith(".webp")).length,
          bytes: resources.reduce((sum, item) => sum + item.transferSize, 0) };
      }, catalog);
      if (catalog) {
        metrics.search = await page.evaluate(() => new Promise((resolve) => {
          const search = document.querySelector("#catalog-search");
          const start = performance.now();
          const observer = new MutationObserver(() => {
            observer.disconnect();
            resolve(performance.now() - start);
          });
          observer.observe(document.querySelector("#catalog-grid"), { childList: true });
          search.value = document.querySelector(".catalog-card strong").textContent;
          search.dispatchEvent(new Event("input"));
        }));
      }
      if (mobile) {
        await page.locator('[data-action="layout"]').click();
        await page.waitForTimeout(1100);
        Object.assign(metrics, await page.evaluate(async () => {
          const stage = document.querySelector("#shelf-stage");
          const start = performance.now();
          document.querySelector('[data-action="layout"]').click();
          const handler = performance.now() - start;
          let previous = start, worst = 0, loaded, animation;
          do {
            await new Promise(requestAnimationFrame);
            const now = performance.now();
            worst = Math.max(worst, now - previous);
            previous = now;
            if (!stage.classList.contains("is-loading-covers")) loaded ??= now - start;
            if (!stage.classList.contains("is-vortex-animating")) animation ??= now - start;
            if (now - start > 15000) throw new Error("Vortex timeout");
          } while (!loaded || !animation);
          return { handler, worst, loaded, animation };
        }));
      }
      metrics.geometry = createHash("sha256").update(JSON.stringify(metrics.geometry)).digest("hex");
      console.log(JSON.stringify({ run, path, ...metrics }));
      await page.context().close();
    }
  }
} finally {
  await browser.close();
  server.close();
}
