import { loadCover, retryFailedCovers, thumbnailFor } from "./lib/covers.js?v=30";
import { categoryCounts, toggleCategory } from "./lib/catalog.js?v=30";
import { loadMediaData } from "./lib/media-data.js?v=30";
import { coverRatio, createPosterCanvas } from "./lib/poster.js?v=30";
import { pathForType, typeFromPath } from "./lib/routes.js?v=30";
import { createScatterLayout, createTidyLayout, createVortexLayout, placementIntersectsViewportMargin, stageHeightFor, topVortexLayerIndexes, viewportPriorityIndexes } from "./lib/layouts.js?v=30";

const typeLabels = { book: "书", film: "影", music: "音" };
const pageMeta = {
  book: { title: "阿崔的精神地图", description: "阿崔的精神地图：读过的书、看过的电影、听过的音乐。" },
  film: { title: "影 · 阿崔的精神地图", description: "阿崔看过的电影。" },
  music: { title: "音 · 阿崔的精神地图", description: "阿崔听过的音乐。" },
};
// 三种排布是互斥的，移动端塞不下三个并列按钮：合成一个循环键，按钮文字就是当前排布。
const layoutModes = ["scatter", "tidy", "vortex"];
const layoutLabels = { scatter: "散落", tidy: "整理", vortex: "漩涡" };
const state = { type: document.body.dataset.mediaType || typeFromPath(location.pathname), all: [], items: [], mode: "scatter", seed: 0, category: "全部", categoryBeforePicking: null, picking: false, picked: [], dragging: false, savedScroll: 0 };
const stage = document.querySelector("#shelf-stage");
const controls = document.querySelector("#shelf-controls");
const filterPanel = document.querySelector("#filter-panel");
const workDialog = document.querySelector("#work-dialog");
const workFlip = document.querySelector("#work-flip");
const posterDialog = document.querySelector("#poster-dialog");
const filterAction = document.querySelector('[data-action="filter"]');
const layoutAction = document.querySelector('[data-action="layout"]');
const shareAction = document.querySelector('[data-action="share"]');
let transientTrigger = { owner: null, trigger: null };
let posterUrl = null;
const COVER_PLACEHOLDER = "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";
const VORTEX_COVER_BATCH_SIZE = 16;
const VORTEX_COVER_BATCH_INTERVAL = 16;
const loadingThumbnails = new Map();
const pendingVortexCovers = new Set();
let batchTimer = 0;
let coverObserver = null;
let hydrationGeneration = 0;
let layoutGeneration = 0;
let layoutReleaseTimer = 0;
let loadStatus = "loading";
let loadInFlight = null;
let coverPointer = null;
let coverFrame = 0;
let coverPosition = null;
let skipFlipClick = false;
let posterGeneration = 0;
let posterController = null;

function cancelPosterJob() {
  posterGeneration += 1;
  posterController?.abort(new DOMException("海报生成已取消", "AbortError"));
  posterController = null;
}

async function awaitPosterStep(promise, signal) {
  if (signal.aborted) throw signal.reason;
  let onAbort;
  const aborted = new Promise((resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

function waitForPosterImage(image, signal) {
  if (image.complete) {
    return image.naturalWidth > 1 ? Promise.resolve() : Promise.reject(new Error(`封面加载失败：${image.alt}`));
  }
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      image.removeEventListener("load", loaded);
      image.removeEventListener("error", failed);
      signal.removeEventListener("abort", aborted);
    };
    const loaded = () => {
      cleanup();
      if (image.naturalWidth > 1) resolve();
      else reject(new Error(`封面加载失败：${image.alt}`));
    };
    const failed = () => { cleanup(); reject(new Error(`封面加载失败：${image.alt}`)); };
    const aborted = () => { cleanup(); reject(signal.reason); };
    image.addEventListener("load", loaded, { once: true });
    image.addEventListener("error", failed, { once: true });
    signal.addEventListener("abort", aborted, { once: true });
    if (image.complete) loaded();
  });
}

function assertCurrentPosterJob(generation, controller) {
  if (controller.signal.aborted) throw controller.signal.reason;
  if (posterGeneration !== generation || posterController !== controller) {
    throw new DOMException("海报生成已取消", "AbortError");
  }
}

function resetCoverTilt() {
  cancelAnimationFrame(coverFrame);
  coverFrame = 0;
  coverPosition = null;
  coverPointer = null;
  workFlip.classList.remove("is-tilting");
  workFlip.style.removeProperty("--tilt-x");
  workFlip.style.removeProperty("--tilt-y");
  workFlip.style.removeProperty("--glint-x");
}

function trackCoverTilt(clientX, clientY) {
  coverPosition = { x: clientX, y: clientY };
  if (coverFrame) return;
  coverFrame = requestAnimationFrame(() => {
    coverFrame = 0;
    const bounds = workFlip.getBoundingClientRect();
    const x = Math.max(-1, Math.min(1, (coverPosition.x - bounds.left - bounds.width / 2) / (bounds.width / 2)));
    const y = Math.max(-1, Math.min(1, (coverPosition.y - bounds.top - bounds.height / 2) / (bounds.height / 2)));
    workFlip.style.setProperty("--tilt-x", `${-y * 6}deg`);
    workFlip.style.setProperty("--tilt-y", `${x * 6}deg`);
    workFlip.style.setProperty("--glint-x", `${x * 35}%`);
    workFlip.classList.add("is-tilting");
  });
}

function canTiltCover() {
  return state.type === "music" && workDialog.open && !workFlip.classList.contains("is-flipped") && !matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function label(item) { return [item.title, item.creator].filter(Boolean).join("，"); }
function monthLabel(item) { return item.type === "book" && item.completedMonth ? `完读日期：${item.completedMonth.replace("-", "年")}月` : ""; }

function stageViewport() {
  return { top: scrollY - stage.offsetTop, height: innerHeight };
}

function setObjectPlacement(object, place, delay) {
  object.style.setProperty("--left", `${place.left}px`);
  object.style.setProperty("--top", `${place.top}px`);
  object.style.setProperty("--cover-width", `${place.width}px`);
  object.style.setProperty("--rotation", `${place.rotation}deg`);
  object.style.setProperty("--scale", place.scale);
  object.style.setProperty("--layer", place.layer);
  object.style.setProperty("--ratio", place.ratio);
  object.style.setProperty("--delay", `${delay}ms`);
}

function hydrateObject(object, highPriority = false, settled) {
  const image = object.querySelector("img");
  if (highPriority) image.fetchPriority = "high";
  const cover = image.dataset.src;
  if (!cover) return;
  const source = state.mode === "vortex" ? thumbnailFor(cover) : cover;
  delete image.dataset.src;
  coverObserver?.unobserve(object);
  image.dataset.loading = "";
  loadCover(image, source, cover, () => {
    delete image.dataset.loading;
    if (pendingVortexCovers.delete(image) && !pendingVortexCovers.size) {
      stage.classList.remove("is-loading-covers");
    }
    settled?.();
  });
}

function cancelHydrationWork() {
  hydrationGeneration += 1;
  coverObserver?.disconnect();
  coverObserver = null;
  clearTimeout(batchTimer);
  batchTimer = 0;
  for (const [image, cover] of loadingThumbnails) {
    image.onload = image.onerror = null;
    delete image.dataset.loading;
    image.dataset.src = cover;
    image.src = COVER_PLACEHOLDER;
  }
  loadingThumbnails.clear();
  pendingVortexCovers.clear();
  stage.classList.remove("is-loading-covers");
  return hydrationGeneration;
}

function loadVortex(objects, placements, priority, generation) {
  const ordered = new Set([...priority, ...topVortexLayerIndexes(placements), ...objects.keys()]);
  const pending = [...ordered].filter((index) => {
    const image = objects[index].querySelector("img");
    if (image.src.endsWith("-160.webp") && image.naturalWidth > 1) delete image.dataset.src;
    // 包括进入漩涡前已经发出、仍在加载或重试的封面。
    if (image.dataset.src || image.hasAttribute("data-loading")) pendingVortexCovers.add(image);
    return image.dataset.src;
  });
  stage.classList.toggle("is-loading-covers", pendingVortexCovers.size > 0);
  let offset = 0;
  function schedule() {
    if (offset < pending.length && !batchTimer && generation === hydrationGeneration) {
      batchTimer = setTimeout(loadBatch, VORTEX_COVER_BATCH_INTERVAL);
    }
  }
  function loadBatch() {
    batchTimer = 0;
    if (generation !== hydrationGeneration || !navigator.onLine) return;
    while (offset < pending.length && loadingThumbnails.size < VORTEX_COVER_BATCH_SIZE) {
      const index = pending[offset++];
      const object = objects[index];
      const image = object.querySelector("img");
      if (!image.dataset.src) continue;
      loadingThumbnails.set(image, image.dataset.src);
      hydrateObject(object, priority.includes(index), () => {
        loadingThumbnails.delete(image);
        schedule();
      });
    }
  }
  loadBatch();
}

function refreshHydration(objects, placements, viewport) {
  const generation = cancelHydrationWork();
  stage.querySelectorAll('.media-object img[fetchpriority]').forEach((image) => image.removeAttribute("fetchpriority"));
  const priority = viewportPriorityIndexes(placements, viewport);
  if (state.mode === "vortex") {
    priority.forEach((index) => { objects[index].querySelector("img").fetchPriority = "high"; });
    loadVortex(objects, placements, priority, generation);
    return;
  }
  // 退出漩涡时先保留缩略图，只为即将进入视口的卡片换清晰图。
  objects.forEach((object) => {
    const image = object.querySelector("img");
    if (image.src.endsWith("-160.webp")) image.dataset.src = state.items[Number(object.dataset.index)].cover;
  });
  priority.forEach((index) => hydrateObject(objects[index], true));
  if (typeof IntersectionObserver !== "function") {
    objects.forEach((object) => hydrateObject(object));
    return;
  }
  placements.forEach((placement, index) => {
    if (!placementIntersectsViewportMargin(placement, viewport)) return;
    const object = objects[index];
    if (!placementIntersectsViewportMargin(placement, viewport, 0)) {
      object.querySelector("img").fetchPriority = "low";
    }
    hydrateObject(object);
  });
  coverObserver = new IntersectionObserver((entries) => {
    if (generation !== hydrationGeneration) return;
    entries.forEach((entry) => {
      if (entry.isIntersecting && entry.target.isConnected && stage.contains(entry.target)) hydrateObject(entry.target);
    });
  }, { rootMargin: "50% 0px" });
  objects.forEach((object) => {
    if (object.querySelector("img")?.dataset.src) coverObserver.observe(object);
  });
}

function placementFor(items) {
  const viewport = { width: document.documentElement.clientWidth, height: innerHeight };
  if (state.mode === "tidy") return createTidyLayout(items, viewport, state.type);
  if (state.mode === "vortex") return createVortexLayout(items, viewport, state.type);
  return createScatterLayout(items, viewport, state.seed, state.type);
}

function updateStage(objects, layout, viewport) {
  stage.dataset.mode = state.mode;
  stage.dataset.mediaType = state.type;
  stage.style.height = `${stageHeightFor(layout, state.mode)}px`;
  layoutAction.textContent = layoutLabels[state.mode];
  layoutAction.setAttribute("aria-label", `当前排布：${layoutLabels[state.mode]}，点击换下一种`);
  // 布局变矮时，浏览器可能把原来的滚动位置拉回页面底部。
  refreshHydration(objects, layout, viewport.top > 0 ? stageViewport() : viewport);
}

function applyLayout() {
  const objects = [...stage.querySelectorAll(".media-object")];
  const visible = objects.filter((object) => !object.classList.contains("is-dimmed"));
  const previousMode = stage.dataset.mode || state.mode;
  const previous = visible.map((object) => previousMode === "vortex" ? {
    layer: Number.parseFloat(object.style.getPropertyValue("--layer")),
  } : {
    top: Number.parseFloat(object.style.getPropertyValue("--top")),
    width: Number.parseFloat(object.style.getPropertyValue("--cover-width")),
    ratio: Number.parseFloat(object.style.getPropertyValue("--ratio")),
  });
  const layout = placementFor(visible.map((object) => state.items[Number(object.dataset.index)]));
  const viewport = stageViewport();
  const previousVortexFront = new Set(previousMode === "vortex" ? topVortexLayerIndexes(previous) : []);
  const nextVortexFront = new Set(state.mode === "vortex" ? topVortexLayerIndexes(layout) : []);
  const generation = ++layoutGeneration;
  visible.forEach((object, index) => {
    const place = layout[index];
    if (!place) return;
    const previousIsNearby = previousMode === "vortex"
      ? previousVortexFront.has(index)
      : placementIntersectsViewportMargin(previous[index], viewport, 0);
    const nextIsNearby = state.mode === "vortex"
      ? nextVortexFront.has(index)
      : placementIntersectsViewportMargin(place, viewport, 0);
    const animate = previousIsNearby || nextIsNearby;
    object.classList.toggle("is-layout-instant", !animate);
    object.classList.toggle("is-vortex-back", state.mode === "vortex" && !nextVortexFront.has(index));
    setObjectPlacement(object, place, animate ? Math.min(index * (state.mode === "vortex" ? 8 : 18), 160) : 0);
  });
  stage.classList.toggle("is-vortex-animating", state.mode === "vortex");
  updateStage(visible, layout, viewport);
  clearTimeout(layoutReleaseTimer);
  const duration = state.mode === "scatter" ? 180 : state.mode === "tidy" ? 700 : 900;
  layoutReleaseTimer = setTimeout(async () => {
    if (state.mode === "vortex") {
      const transitions = stage.getAnimations({ subtree: true }).filter((animation) => animation.transitionProperty === "transform");
      await Promise.allSettled(transitions.map((animation) => animation.finished));
    }
    if (generation !== layoutGeneration) return;
    stage.classList.remove("is-vortex-animating");
    stage.querySelectorAll(".media-object.is-layout-instant").forEach((object) => object.classList.remove("is-layout-instant"));
  }, duration + 160);
}

function rememberTrigger(owner, element) {
  transientTrigger = { owner, trigger: element instanceof HTMLElement ? element : null };
}

function clearTrigger(owner) {
  if (transientTrigger.owner !== owner) return null;
  const trigger = transientTrigger.trigger;
  transientTrigger = { owner: null, trigger: null };
  return trigger;
}

function restoreTrigger(owner) {
  const trigger = clearTrigger(owner);
  if (trigger?.isConnected) trigger.focus();
}

function clearAllTransientOwnership() {
  transientTrigger = { owner: null, trigger: null };
}

function closeFilter({ restoreFocus = false } = {}) {
  filterPanel.hidden = true;
  filterAction.setAttribute("aria-expanded", "false");
  if (restoreFocus) restoreTrigger("filter");
  else clearTrigger("filter");
}

// 同一时刻只能有一个元素叫 work-card，所以名字在回调里交接：开的时候从封面交给详情卡，关的时候交还。
// 名字必须在 startViewTransition 之前挂好——旧状态是同步截取的。
let morphSource = null;
const canMorph = () => typeof document.startViewTransition === "function" && !matchMedia("(prefers-reduced-motion: reduce)").matches;
const dropMorphName = (element) => { if (element) element.style.viewTransitionName = ""; };
// 动画被跳过时（切到后台标签页、系统降级）ready 会 reject，没人接就是一条控制台报错。
// 收尾统一交给 finished：无论成没成，名字都得还回去。
function settle(transition, done) {
  transition.ready.catch(() => {});
  transition.finished.then(done, done);
}

function morphOpen(source) {
  dropMorphName(morphSource);
  morphSource = source?.isConnected ? source : null;
  if (!canMorph() || !morphSource) { workDialog.showModal(); return; }
  morphSource.style.viewTransitionName = "work-card";
  const from = morphSource;
  settle(document.startViewTransition(() => {
    dropMorphName(from);
    workDialog.showModal();
  }), () => dropMorphName(from));
}

// morph 只给"用户主动收起详情卡"的三条路（关闭按钮、点背景、Esc）；
// 顺手关掉的场景（开筛选、进选片、切页）不播动画，那会儿用户的注意力已经在别处了。
function closeWork({ restoreFocus = false, morph = false } = {}) {
  resetCoverTilt();
  const trigger = clearTrigger("work");
  const back = morphSource;
  morphSource = null;
  const finish = () => { if (restoreFocus && trigger?.isConnected) trigger.focus(); };
  if (!morph || !canMorph() || !back?.isConnected || !workDialog?.open) {
    workDialog?.close();
    finish();
    return;
  }
  settle(document.startViewTransition(() => {
    workDialog.close();
    back.style.viewTransitionName = "work-card";
    finish();
  }), () => dropMorphName(back));
}

function createObject(item, index, placement) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "media-object";
  button.dataset.index = index;
  button.dataset.categories = item.categories.join("|");
  button.setAttribute("aria-label", label(item));
  const image = document.createElement("img");
  image.src = COVER_PLACEHOLDER;
  image.dataset.src = item.cover;
  image.alt = label(item);
  image.width = 320;
  image.height = Math.round(320 / coverRatio(item.type));
  image.decoding = "async";
  const information = document.createElement("span");
  information.className = "object-info";
  information.id = `object-info-${state.type}-${index}`;
  button.setAttribute("aria-describedby", information.id);
  const title = document.createElement("strong");
  const creator = document.createElement("span");
  const categories = document.createElement("small");
  title.textContent = item.title;
  creator.textContent = item.creator ?? "";
  categories.textContent = [monthLabel(item), ...item.categories].filter(Boolean).join(" · ");
  information.append(title, creator, categories);
  button.append(image, information);
  setObjectPlacement(button, placement, 0);
  return button;
}

function setFlipped(flipped) {
  resetCoverTilt();
  workFlip.classList.toggle("is-flipped", flipped);
  workFlip.setAttribute("aria-pressed", String(flipped));
  workFlip.setAttribute("aria-label", flipped ? `${workFlip.dataset.detailLabel}。翻回作品封面` : "翻转查看作品信息");
}

function openWork(item, trigger) {
  resetCoverTilt();
  closeTransientStates();
  rememberTrigger("work", trigger);
  document.querySelector("#poster-dialog")?.close();
  workFlip.dataset.titleLength = item.title.length > 42 ? "long" : "short";
  workDialog.style.setProperty("--detail-ratio", coverRatio(item.type));
  const cover = document.querySelector("#work-cover");
  cover.fetchPriority = "high";
  loadCover(cover, item.coverLarge || item.cover, item.cover);
  cover.alt = label(item);
  document.querySelector("#work-type").textContent = typeLabels[item.type];
  document.querySelector("#work-title").textContent = item.title;
  document.querySelector("#work-creator").textContent = item.creator ?? "";
  document.querySelector("#work-meta").textContent = [monthLabel(item), ...(item.categories ?? [])].filter(Boolean).join(" · ");
  const score = item.type === "book" ? Math.max(0, Math.min(5, Number(item.rating) || 0)) : 0;
  const rating = document.querySelector("#work-rating");
  rating.hidden = item.type !== "book";
  rating.setAttribute("aria-label", score ? `个人评分 ${score} / 5` : "尚未录入个人评分");
  rating.replaceChildren(...Array.from({ length: 5 }, (_, index) => {
    const dot = document.createElement("i");
    dot.className = index < score ? "is-filled" : "";
    return dot;
  }));
  const ratingLabel = item.type === "book"
    ? (score ? `个人评分 ${score} / 5` : "尚未录入个人评分")
    : "";
  workFlip.dataset.detailLabel = [item.title, item.creator, document.querySelector("#work-meta").textContent, ratingLabel].filter(Boolean).join("，");
  setFlipped(item.type !== "music" && matchMedia("(hover: none)").matches);
  morphOpen(trigger);
}

function setError(message) {
  cancelHydrationWork();
  clearTimeout(layoutReleaseTimer);
  stage.replaceChildren();
  stage.classList.add("shelf-state");
  const stateMessage = document.createElement("div");
  stateMessage.className = "shelf-error";
  const title = document.createElement("strong");
  const detail = document.createElement("span");
  const retry = document.createElement("button");
  title.textContent = "暂时无法打开这张精神地图";
  detail.textContent = message;
  retry.type = "button";
  retry.dataset.action = "retry";
  retry.textContent = "重新读取";
  stateMessage.append(title, detail, retry);
  stage.append(stateMessage);
  stage.setAttribute("aria-busy", "false");
  document.querySelector("#item-count").textContent = "—";
  setShelfActionsEnabled(false);
}

function setShelfActionsEnabled(enabled) {
  [layoutAction, filterAction, shareAction].forEach((button) => { button.disabled = !enabled; });
}

function showShelfLoading() {
  const message = document.createElement("p");
  message.className = "shelf-loading";
  message.setAttribute("role", "status");
  message.textContent = "正在展开收藏…";
  stage.classList.remove("shelf-state");
  stage.replaceChildren(message);
  stage.setAttribute("aria-busy", "true");
  document.querySelector("#item-count").textContent = "…";
  setShelfActionsEnabled(false);
}

function updatePageMeta() {
  document.querySelector("#item-kind").textContent = typeLabels[state.type];
  const meta = pageMeta[state.type];
  document.title = meta.title;
  document.querySelector('meta[name="description"]')?.setAttribute("content", meta.description);
  document.querySelector(".media-nav [aria-current]")?.removeAttribute("aria-current");
  document.querySelector(`.media-nav [data-type="${state.type}"]`)?.setAttribute("aria-current", "page");
  stage.setAttribute("aria-label", `${typeLabels[state.type]}的收藏`);
}

function render() {
  clearTimeout(layoutReleaseTimer);
  stage.classList.remove("is-vortex-animating");
  stage.classList.remove("shelf-state");
  const initialLayout = placementFor(state.items);
  const viewport = stageViewport();
  const priority = new Set(viewportPriorityIndexes(initialLayout, viewport));
  const objects = state.items.map((item, index) => {
    const object = createObject(item, index, initialLayout[index]);
    if (priority.has(index)) hydrateObject(object, true);
    return object;
  });
  stage.replaceChildren(...objects);
  document.querySelector("#item-count").textContent = state.items.length;
  updateFilterActionLabel();
  updateStage(objects, initialLayout, viewport);
  stage.setAttribute("aria-busy", "false");
  setShelfActionsEnabled(true);
}

function filter(category) {
  state.category = category;
  const matches = category === "全部" ? state.items.length : state.items.filter((item) => item.categories.includes(category)).length;
  stage.querySelectorAll(".media-object").forEach((object) => {
    const visible = category === "全部" || object.dataset.categories.split("|").includes(category);
    object.classList.toggle("is-dimmed", !visible);
    object.setAttribute("aria-hidden", String(!visible));
    object.tabIndex = visible ? 0 : -1;
  });
  document.querySelectorAll(".filter-pill").forEach((pill) => {
    const active = pill.dataset.category === category;
    pill.classList.toggle("is-active", active);
    pill.setAttribute("aria-pressed", String(active));
  });
  updateFilterActionLabel(category, matches);
  applyLayout();
}

function updateFilterActionLabel(category = state.category, matches = category === "全部" ? state.items.length : state.items.filter((item) => item.categories.includes(category)).length) {
  const action = document.querySelector('[data-action="filter"]');
  if (!action) return;
  const mobile = matchMedia("(max-width: 639px)").matches;
  action.textContent = category === "全部" ? "筛选" : mobile ? `筛选 ${matches}` : `${category} ${matches}`;
  action.setAttribute("aria-label", category === "全部" ? "筛选分类" : `当前筛选：${category}，${matches}件作品`);
}

function renderFilters() {
  filterPanel.replaceChildren(...[["全部", state.items.length], ...categoryCounts(state.items)].map(([category, count]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = category === "全部" ? "filter-pill is-active" : "filter-pill";
    button.dataset.category = category;
    button.setAttribute("aria-pressed", String(category === "全部"));
    button.textContent = `${category} ${count}`;
    return button;
  }));
}

function closeTransientStates() {
  closeFilter({ restoreFocus: false });
  if (state.picking) startPicking(false, { restoreFocus: false });
  closeWork({ restoreFocus: false });
  closePoster({ restoreFocus: false });
  clearAllTransientOwnership();
}

function showFilters() {
  if (state.picking) startPicking(false, { restoreFocus: false });
  const opening = filterPanel.hidden;
  if (opening) {
    closeWork({ restoreFocus: false });
    clearAllTransientOwnership();
    rememberTrigger("filter", filterAction);
  }
  filterPanel.hidden = !opening;
  filterAction.setAttribute("aria-expanded", String(opening));
  if (opening) requestAnimationFrame(() => filterPanel.querySelector(".filter-pill")?.focus());
  else closeFilter({ restoreFocus: true });
}

function startPicking(force, { restoreFocus = true } = {}) {
  const nextPicking = typeof force === "boolean" ? force : !state.picking;
  if (state.picking && !nextPicking) cancelPosterJob();
  state.picking = nextPicking;
  let shareTrigger = null;
  closeFilter({ restoreFocus: false });
  closeWork({ restoreFocus: false });
  if (state.picking) {
    state.categoryBeforePicking = state.category;
    if (state.category !== "全部") filter("全部");
    clearAllTransientOwnership();
    rememberTrigger("share", shareAction);
  } else {
    const previousCategory = state.categoryBeforePicking;
    state.categoryBeforePicking = null;
    if (previousCategory && previousCategory !== "全部") filter(previousCategory);
    shareTrigger = clearTrigger("share");
  }
  state.picked = [];
  stage.querySelectorAll(".media-object").forEach((object) => {
    object.classList.remove("is-picked");
    if (state.picking) object.setAttribute("aria-pressed", "false");
    else object.removeAttribute("aria-pressed");
  });
  document.body.classList.toggle("is-picking", state.picking);
  document.querySelector("#share-action").textContent = state.picking ? "取消" : "分享";
  document.querySelector("#pick-status").hidden = !state.picking;
  document.querySelector("#pick-status .pick-label").firstChild.textContent = `选择五件${typeLabels[state.type]}藏品 `;
  updatePickStatus();
  if (state.picking) requestAnimationFrame(() => stage.querySelector('.media-object:not([aria-hidden="true"])')?.focus());
  else if (restoreFocus && shareTrigger?.isConnected) shareTrigger.focus();
}

function updatePickStatus() {
  document.querySelector("#pick-count").textContent = state.picked.length;
  document.querySelector("#make-poster").disabled = state.picked.length !== 5;
}

async function createPoster() {
  cancelPosterJob();
  const generation = posterGeneration;
  const controller = new AbortController();
  const { signal } = controller;
  const posterTrigger = transientTrigger.owner === "share" ? transientTrigger.trigger : shareAction;
  const mediaType = state.type;
  const items = state.picked.map((index) => {
    const item = state.items[index];
    const image = new Image();
    image.alt = label(item);
    image.src = item.coverLarge || item.cover;
    return { image, item };
  });
  posterController = controller;
  const timer = setTimeout(() => controller.abort(new Error("海报生成超时，请重试")), 20_000);
  try {
    await Promise.all(items.map(async ({ image, item }) => {
      try {
        await waitForPosterImage(image, signal);
      } catch (error) {
        if (signal.aborted || !item.coverLarge) throw error;
        image.src = item.cover;
        await waitForPosterImage(image, signal);
      }
      assertCurrentPosterJob(generation, controller);
      await awaitPosterStep(image.decode(), signal);
      assertCurrentPosterJob(generation, controller);
      if (!image.complete || image.naturalWidth <= 1 || image.currentSrc.startsWith("data:")) {
        throw new Error(`封面解码失败：${image.alt}`);
      }
    }));
    assertCurrentPosterJob(generation, controller);
    // 字体是 font-display:swap 懒加载的，canvas 不会等它：不先 load 就会画成回退字形。
    // 声明必须和 poster.js 里的 context.font 一致，否则匹配不上。
    await awaitPosterStep(document.fonts.load('72px "LXGW WenKai"'), signal);
    assertCurrentPosterJob(generation, controller);
    const canvas = createPosterCanvas(mediaType, items);
    const blob = await awaitPosterStep(new Promise((resolve) => canvas.toBlob(resolve, "image/png")), signal);
    assertCurrentPosterJob(generation, controller);
    if (!blob) throw new Error("海报生成失败，请重试");
    const nextUrl = URL.createObjectURL(blob);
    if (posterUrl) URL.revokeObjectURL(posterUrl);
    posterUrl = nextUrl;
    startPicking(false, { restoreFocus: false });
    rememberTrigger("poster", posterTrigger);
    document.querySelector("#poster-preview").src = posterUrl;
    document.querySelector("#poster-download").href = posterUrl;
    const share = document.querySelector("#poster-share");
    const file = new File([blob], "acui-spiritual-map.png", { type: "image/png" });
    const canShare = typeof navigator.canShare === "function" && navigator.canShare({ files: [file] });
    share.hidden = !canShare;
    share.onclick = () => navigator.share({ files: [file] }).catch(() => {});
    posterDialog.showModal();
  } finally {
    clearTimeout(timer);
    if (posterController === controller) posterController = null;
  }
}

function closePoster({ restoreFocus = false } = {}) {
  const trigger = clearTrigger("poster");
  posterDialog?.close();
  if (restoreFocus && trigger?.isConnected) trigger.focus();
}

function enableDrag(object, event) {
  if (state.picking || event.pointerType === "touch" || event.button !== 0) return;
  const start = { x: event.clientX, y: event.clientY, left: Number.parseFloat(object.style.getPropertyValue("--left")) || object.offsetLeft, top: Number.parseFloat(object.style.getPropertyValue("--top")) || object.offsetTop };
  let moved = false;
  let finished = false;
  const maxLeft = Math.max(stage.clientWidth - object.offsetWidth, 0);
  const maxTop = Math.max(stage.clientHeight - object.offsetHeight, 0);
  const move = (next) => {
    const dx = next.clientX - start.x;
    const dy = next.clientY - start.y;
    moved ||= Math.hypot(dx, dy) > 6;
    if (!moved) return;
    object.style.setProperty("--left", `${Math.min(Math.max(start.left + dx, 0), maxLeft)}px`);
    object.style.setProperty("--top", `${Math.min(Math.max(start.top + dy, 0), maxTop)}px`);
    state.dragging = true;
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    object.removeEventListener("pointermove", move);
    object.removeEventListener("pointerup", finish);
    object.removeEventListener("pointercancel", finish);
    window.removeEventListener("pointerup", finish);
    window.removeEventListener("pointercancel", finish);
    object.releasePointerCapture?.(event.pointerId);
    object.classList.remove("is-dragging");
    setTimeout(() => { state.dragging = false; }, 0);
  };
  object.setPointerCapture(event.pointerId);
  object.classList.add("is-dragging");
  object.addEventListener("pointermove", move);
  object.addEventListener("pointerup", finish);
  object.addEventListener("pointercancel", finish);
  window.addEventListener("pointerup", finish, { once: true });
  window.addEventListener("pointercancel", finish, { once: true });
}

function renderType(type, push = false) {
  closeTransientStates();
  state.type = type;
  document.body.dataset.mediaType = type;
  updatePageMeta();
  if (push) {
    history.pushState({ type }, "", pathForType(type));
    scrollTo({ top: 0, behavior: "instant" });
  }
  if (loadStatus !== "ready") return;
  state.category = "全部";
  state.mode = "scatter";
  state.seed += 1;
  state.items = state.all.filter((item) => item.type === type);
  renderFilters();
  render();
}

async function load() {
  if (loadInFlight) return loadInFlight;
  loadStatus = "loading";
  closeTransientStates();
  showShelfLoading();
  loadInFlight = (async () => {
    try {
      state.all = await loadMediaData();
      loadStatus = "ready";
      renderType(state.type);
    } catch (error) {
      loadStatus = "error";
      setError(error instanceof Error ? error.message : "请检查数据文件后重试");
    } finally {
      loadInFlight = null;
    }
  })();
  return loadInFlight;
}

controls.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.dataset.action === "layout") {
    closeFilter({ restoreFocus: false });
    const previous = state.mode;
    const next = layoutModes[(layoutModes.indexOf(previous) + 1) % layoutModes.length];
    if (next === "vortex") state.savedScroll = scrollY;
    state.mode = next;
    if (next === "scatter") state.seed += 1;
    applyLayout();
    if (previous === "vortex") scrollTo({ top: state.savedScroll, behavior: "instant" });
  }
  if (button.dataset.action === "filter") showFilters();
  if (button.dataset.action === "share") startPicking();
  if (button.dataset.action === "retry") load();
});
document.querySelector(".media-nav").addEventListener("click", (event) => {
  const link = event.target.closest("[data-type]");
  if (!link) return;
  event.preventDefault();
  const type = link.dataset.type;
  if (type && type !== state.type) renderType(type, true);
});
addEventListener("popstate", () => renderType(typeFromPath(location.pathname)));
stage.addEventListener("pointerdown", (event) => { const object = event.target.closest(".media-object"); if (object) enableDrag(object, event); });
stage.addEventListener("focusin", (event) => { const object = event.target.closest(".media-object"); if (object) hydrateObject(object); });
stage.addEventListener("click", (event) => { if (event.target.closest('[data-action="retry"]')) load(); });
stage.addEventListener("click", (event) => {
  const object = event.target.closest(".media-object");
  if (!object || state.dragging) return;
  hydrateObject(object, true);
  const index = Number(object.dataset.index); const position = state.picked.indexOf(index);
  if (!state.picking) { openWork(state.items[index], object); return; }
  if (position >= 0) state.picked.splice(position, 1); else if (state.picked.length < 5) state.picked.push(index);
  object.classList.toggle("is-picked", state.picked.includes(index)); object.setAttribute("aria-pressed", String(state.picked.includes(index))); updatePickStatus();
});
filterPanel.addEventListener("click", (event) => {
  const pill = event.target.closest("[data-category]");
  if (!pill) return;
  filter(toggleCategory(state.category, pill.dataset.category));
  closeFilter({ restoreFocus: true });
});
// 封面是懒加载的，createPoster 等不到图就抛错；不接住的话用户点了按钮页面毫无反应。
// 文案写回 pick-status（本来就是 aria-live 区域），按钮由 updatePickStatus 复原，让人能重试。
document.querySelector("#make-poster").addEventListener("click", async (event) => {
  event.currentTarget.disabled = true;
  const task = createPoster();
  const generation = posterGeneration;
  try {
    await task;
  } catch (error) {
    if (error.name !== "AbortError" && posterGeneration === generation) {
      document.querySelector("#pick-status .pick-label").firstChild.textContent = `${error.message}，请重试 `;
    }
  } finally {
    if (posterGeneration === generation) updatePickStatus();
  }
});
document.querySelector("#copy-link").addEventListener("click", async (event) => {
  const button = event.currentTarget;
  try { await navigator.clipboard.writeText(location.href); button.textContent = "已复制"; } catch { button.textContent = "复制失败"; }
  setTimeout(() => { button.textContent = "复制本站链接"; }, 1600);
});
document.querySelectorAll(".dialog-close").forEach((button) => button.addEventListener("click", () => {
  const dialog = button.closest("dialog");
  if (dialog?.id === "poster-dialog") closePoster({ restoreFocus: true });
  else dialog?.close();
}));
document.querySelectorAll(".work-close").forEach((button) => button.addEventListener("click", () => closeWork({ restoreFocus: true, morph: true })));
workFlip.addEventListener("pointerdown", (event) => {
  if (event.pointerType !== "touch") skipFlipClick = false;
  if (event.pointerType !== "touch" && !canTiltCover()) return;
  coverPointer = { id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
  workFlip.setPointerCapture(event.pointerId);
});
workFlip.addEventListener("pointermove", (event) => {
  if (event.pointerType !== "mouse" && coverPointer?.id !== event.pointerId) return;
  if (coverPointer?.id === event.pointerId && Math.hypot(event.clientX - coverPointer.x, event.clientY - coverPointer.y) > 8) coverPointer.moved = true;
  if (!canTiltCover()) return;
  trackCoverTilt(event.clientX, event.clientY);
}, { passive: true });
workFlip.addEventListener("pointerup", (event) => {
  if (coverPointer?.id !== event.pointerId) return;
  const moved = coverPointer.moved;
  if (event.pointerType === "touch") {
    if (!moved) setFlipped(!workFlip.classList.contains("is-flipped"));
    skipFlipClick = true;
  } else {
    skipFlipClick = moved;
  }
  resetCoverTilt();
});
workFlip.addEventListener("pointercancel", resetCoverTilt);
workFlip.addEventListener("pointerleave", (event) => { if (event.pointerType === "mouse") resetCoverTilt(); });
workFlip.addEventListener("click", (event) => {
  if (event.pointerType === "touch") {
    skipFlipClick = false;
    return;
  }
  if (skipFlipClick) {
    skipFlipClick = false;
    return;
  }
  setFlipped(!workFlip.classList.contains("is-flipped"));
});
workFlip.addEventListener("keydown", (event) => {
  if (!workFlip.classList.contains("is-flipped")) return;
  const content = document.querySelector(".work-back-content");
  if (!content || content.scrollHeight <= content.clientHeight) return;
  const distance = Math.max(content.clientHeight * 0.8, 40);
  const targets = {
    ArrowDown: content.scrollTop + 40,
    ArrowUp: content.scrollTop - 40,
    PageDown: content.scrollTop + distance,
    PageUp: content.scrollTop - distance,
    Home: 0,
    End: content.scrollHeight,
  };
  if (!Object.hasOwn(targets, event.key)) return;
  event.preventDefault();
  content.scrollTo({ top: targets[event.key], behavior: "instant" });
});
workDialog.addEventListener("click", (event) => { if (event.target === workDialog) closeWork({ restoreFocus: true, morph: true }); });
// Esc 走的是原生关闭，拦下来换成同一条收回动画。close 事件留作兜底：绕过 closeWork 的原生关闭仍能还焦点。
workDialog.addEventListener("cancel", (event) => { event.preventDefault(); closeWork({ restoreFocus: true, morph: true }); });
workDialog.addEventListener("close", () => restoreTrigger("work"));
document.addEventListener("pointerdown", (event) => {
  if (event.pointerType === "touch") document.body.dataset.touchInput = "true";
  else delete document.body.dataset.touchInput;
}, { capture: true });
document.addEventListener("keydown", () => {
  delete document.body.dataset.touchInput;
}, { capture: true });
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (filterPanel.hidden === false) closeFilter({ restoreFocus: true });
  else if (state.picking) startPicking(false);
  else if (posterDialog?.open) closePoster({ restoreFocus: true });
});
addEventListener("online", () => {
  if (loadStatus !== "ready") return;
  if (workDialog.open) retryFailedCovers(workDialog);
  stage.querySelectorAll("img[data-failed-cover]").forEach((image) => {
    image.dataset.src = image.dataset.failedCover;
    delete image.dataset.failedCover;
  });
  const objects = [...stage.querySelectorAll(".media-object:not(.is-dimmed)")];
  const layout = placementFor(objects.map((object) => state.items[Number(object.dataset.index)]));
  refreshHydration(objects, layout, stageViewport());
});

let resizeFrame = 0;
let layoutWidth = document.documentElement.clientWidth;
addEventListener("resize", () => {
  cancelAnimationFrame(resizeFrame);
  resizeFrame = requestAnimationFrame(() => {
    const width = document.documentElement.clientWidth;
    if (width === layoutWidth && state.mode !== "vortex") return;
    layoutWidth = width;
    if (loadStatus !== "ready") return;
    updateFilterActionLabel();
    applyLayout();
  });
});
load();
