import { categoryCounts, filterCatalog } from "./lib/catalog.js?v=26";
import { loadMediaData } from "./lib/media-data.js?v=26";
import { coverRatio } from "./lib/poster.js?v=26";

const labels = { book: "书", film: "影", music: "音" };
const PAGE_SIZE = 48;
const grid = document.querySelector("#catalog-grid");
const search = document.querySelector("#catalog-search");
const type = document.querySelector("#catalog-type");
const category = document.querySelector("#catalog-category");
const status = document.querySelector("#catalog-status");
let data = [];
let renderTimer = 0;
let loadStatus = "loading";
let loadInFlight = null;
let renderGeneration = 0;
let sentinelObserver = null;

function setControlsEnabled(enabled) {
  [search, type, category].forEach((control) => { control.disabled = !enabled; });
}

function stopSentinel() {
  sentinelObserver?.disconnect();
  sentinelObserver = null;
}

function card(item) {
  const article = document.createElement("article");
  article.className = "catalog-card";
  article.style.setProperty("--ratio", coverRatio(item.type));
  article.setAttribute("role", "listitem");
  const image = document.createElement("img");
  image.src = item.cover;
  image.alt = [item.title, item.creator].filter(Boolean).join("，");
  image.width = 320;
  image.height = Math.round(320 / coverRatio(item.type));
  image.loading = "lazy";
  image.decoding = "async";
  const title = document.createElement("strong");
  const meta = document.createElement("small");
  title.textContent = item.title;
  const month = item.type === "book" && item.completedMonth ? `完读日期：${item.completedMonth.replace("-", "年")}月` : "";
  meta.textContent = [labels[item.type], item.creator, month, ...(item.categories ?? [])].filter(Boolean).join(" · ");
  article.append(image, title, meta);
  return article;
}

function render() {
  if (loadStatus !== "ready") return;
  stopSentinel();
  const generation = ++renderGeneration;
  const source = type.value === "全部" ? data : data.filter((item) => item.type === type.value);
  const results = filterCatalog(source, search.value, category.value);
  grid.replaceChildren();
  status.textContent = results.length ? `找到 ${results.length} 件${type.value === "全部" ? "藏品" : labels[type.value]}` : "没有找到符合条件的藏品";
  if (!results.length) {
    const empty = document.createElement("div");
    const clear = document.createElement("button");
    empty.className = "catalog-empty";
    empty.setAttribute("role", "listitem");
    clear.type = "button";
    clear.className = "catalog-empty-action";
    clear.textContent = "清除搜索";
    clear.addEventListener("click", () => { search.value = ""; render(); search.focus(); });
    empty.append(clear);
    grid.append(empty);
    return;
  }

  let index = 0;
  let sentinel = null;
  const appendPage = () => {
    if (generation !== renderGeneration || index >= results.length) return;
    const fragment = document.createDocumentFragment();
    const end = Math.min(index + PAGE_SIZE, results.length);
    for (; index < end; index += 1) fragment.append(card(results[index]));
    if (sentinel?.isConnected) grid.insertBefore(fragment, sentinel);
    else grid.append(fragment);
    if (index >= results.length) {
      stopSentinel();
      sentinel?.remove();
    }
  };

  appendPage();
  if (index >= results.length) return;

  if (typeof IntersectionObserver === "function") {
    sentinel = document.createElement("div");
    sentinel.className = "catalog-sentinel";
    sentinel.setAttribute("aria-hidden", "true");
    grid.append(sentinel);
    sentinelObserver = new IntersectionObserver((entries) => {
      if (generation !== renderGeneration) return;
      if (entries.some((entry) => entry.isIntersecting)) appendPage();
    }, { rootMargin: "400px 0px" });
    sentinelObserver.observe(sentinel);
    return;
  }

  const appendBatch = () => {
    if (generation !== renderGeneration) return;
    appendPage();
    if (index < results.length) requestAnimationFrame(appendBatch);
  };
  requestAnimationFrame(appendBatch);
}

function renderCategories() {
  if (loadStatus !== "ready") return;
  const source = type.value === "全部" ? data : data.filter((item) => item.type === type.value);
  category.replaceChildren();
  for (const [name, count] of [["全部", source.length], ...categoryCounts(source)]) {
    const option = document.createElement("option");
    option.value = name;
    option.textContent = `${name} (${count})`;
    category.append(option);
  }
}

function renderError(message) {
  stopSentinel();
  clearTimeout(renderTimer);
  setControlsEnabled(false);
  status.textContent = message;
  grid.replaceChildren();
  const retry = document.createElement("button");
  retry.type = "button";
  retry.className = "page-retry";
  retry.textContent = "重新读取";
  retry.addEventListener("click", load);
  grid.append(retry);
}

async function load() {
  if (loadInFlight) return loadInFlight;
  loadStatus = "loading";
  setControlsEnabled(false);
  status.textContent = "正在读取藏品…";
  loadInFlight = (async () => {
    try {
      data = await loadMediaData();
      type.replaceChildren();
      for (const [value, name] of [["全部", "全部"], ["book", "书"], ["film", "影"], ["music", "音"]]) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = name;
        type.append(option);
      }
      loadStatus = "ready";
      setControlsEnabled(true);
      renderCategories();
      render();
    } catch (error) {
      loadStatus = "error";
      renderError(error instanceof Error ? error.message : "媒体数据读取失败");
    } finally {
      loadInFlight = null;
    }
  })();
  return loadInFlight;
}

search.addEventListener("input", () => { clearTimeout(renderTimer); renderTimer = setTimeout(render, 120); });
type.addEventListener("change", () => { renderCategories(); render(); });
category.addEventListener("change", render);
load();
