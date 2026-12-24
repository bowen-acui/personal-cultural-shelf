import { loadCover, retryFailedCovers } from "./lib/covers.js?v=30";
import { categoryCounts, filterCatalog } from "./lib/catalog.js?v=30";
import { loadMediaData } from "./lib/media-data.js?v=30";
import { coverRatio } from "./lib/poster.js?v=30";

const labels = { book: "书", film: "影", music: "音" };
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

function setControlsEnabled(enabled) {
  [search, type, category].forEach((control) => { control.disabled = !enabled; });
}

function card(item) {
  const article = document.createElement("article");
  article.className = "catalog-card";
  article.style.setProperty("--ratio", coverRatio(item.type));
  article.setAttribute("role", "listitem");
  const image = document.createElement("img");
  image.alt = [item.title, item.creator].filter(Boolean).join("，");
  image.width = 320;
  image.height = Math.round(320 / coverRatio(item.type));
  image.loading = "lazy";
  image.decoding = "async";
  loadCover(image, item.cover);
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
  clearTimeout(renderTimer);
  const generation = ++renderGeneration;
  const source = type.value === "全部" ? data : data.filter((item) => item.type === type.value);
  const results = filterCatalog(source, search.value, category.value);
  grid.replaceChildren();
  status.textContent = results.length ? `找到 ${results.length} 件${type.value === "全部" ? "藏品" : labels[type.value]}` : "没有找到符合条件的藏品";
  let index = 0;
  const appendBatch = () => {
    if (generation !== renderGeneration) return;
    const cards = document.createDocumentFragment();
    const end = Math.min(index + 48, results.length);
    for (; index < end; index += 1) cards.append(card(results[index]));
    grid.append(cards);
    if (index < results.length) {
      requestAnimationFrame(appendBatch);
      return;
    }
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
    }
  };
  appendBatch();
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

addEventListener("online", () => retryFailedCovers(grid));
search.addEventListener("input", (event) => {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(render, event.isComposing ? 120 : 60);
});
type.addEventListener("change", () => { renderCategories(); render(); });
category.addEventListener("change", render);
load();
