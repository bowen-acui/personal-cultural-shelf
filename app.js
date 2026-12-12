import { categoryCounts, toggleCategory } from "./lib/catalog.js?v=26";
import { dataPathForType, loadMediaData } from "./lib/media-data.js?v=26";
import { coverRatio, createPosterCanvas } from "./lib/poster.js?v=26";
import { pathForType, typeFromPath } from "./lib/routes.js?v=26";
import { createScatterLayout, createTidyLayout, createVortexLayout, placementIntersectsViewportMargin, stageHeightFor, topVortexLayerIndexes, viewportPriorityIndexes } from "./lib/layouts.js?v=26";

const MEDIA_TYPES = ["book", "film", "music"];
const typeLabels = { book: "书", film: "影", music: "音" };
const pageMeta = {
  book: { title: "阿崔的精神地图", description: "阿崔的精神地图：读过的书、看过的电影、听过的音乐。" },
  film: { title: "影 · 阿崔的精神地图", description: "阿崔看过的电影。" },
  music: { title: "音 · 阿崔的精神地图", description: "阿崔听过的音乐。" },
};
// 三种排布是互斥的，移动端塞不下三个并列按钮：合成一个循环键，按钮文字就是当前排布。
const layoutModes = ["scatter", "tidy", "vortex"];
const layoutLabels = { scatter: "散落", tidy: "整理", vortex: "漩涡" };
const reducedMotionQuery = matchMedia("(prefers-reduced-motion: reduce)");
const hoverNoneQuery = matchMedia("(hover: none)");
const mobileQuery = matchMedia("(max-width: 639px)");

const state = {
  type: document.body.dataset.mediaType || typeFromPath(location.pathname),
  byType: { book: null, film: null, music: null },
  items: [],
  mode: "scatter",
  seed: 0,
  category: "全部",
  categoryBeforePicking: null,
  picking: false,
  picked: [],
  dragging: false,
  savedScroll: 0,
};

const stage = document.querySelector("#shelf-stage");
const controls = document.querySelector("#shelf-controls");
const filterPanel = document.querySelector("#filter-panel");
const workDialog = document.querySelector("#work-dialog");
const workFlip = document.querySelector("#work-flip");
const posterDialog = document.querySelector("#poster-dialog");
const filterAction = document.querySelector('[data-action="filter"]');
const layoutAction = document.querySelector('[data-action="layout"]');
const shareAction = document.querySelector('[data-action="share"]');

const sharedInfo = document.createElement("span");
sharedInfo.id = "shelf-object-info";
sharedInfo.className = "object-info";
sharedInfo.setAttribute("aria-hidden", "true");
const sharedInfoTitle = document.createElement("strong");
const sharedInfoCreator = document.createElement("span");
const sharedInfoMeta = document.createElement("small");
sharedInfo.append(sharedInfoTitle, sharedInfoCreator, sharedInfoMeta);

let stageObjects = [];
let activeInfoObject = null;
let transientTrigger = { owner: null, trigger: null };
let posterUrl = null;
const COVER_PLACEHOLDER = "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";
let coverObserver = null;
let hydrationIdleHandle = 0;
let hydrationGeneration = 0;
let layoutGeneration = 0;
let layoutReleaseTimer = 0;
let loadStatus = "loading";
const typeLoads = new Map();
let prefetchScheduled = false;
let coverPointer = null;
let coverFrame = 0;
let coverPosition = null;
let skipFlipClick = false;
let posterGeneration = 0;
let posterController = null;
let workCoverToken = 0;
let isTouchInput = false;
let lastViewportWidth = document.documentElement.clientWidth;
let resizeTimer = 0;

function scheduleIdle(callback, timeout = 300) {
  if (typeof requestIdleCallback === "function") {
    return { type: "idle", id: requestIdleCallback(callback, { timeout }) };
  }
  return { type: "timer", id: setTimeout(callback, 120) };
}

function cancelIdle(handle) {
  if (!handle) return;
  if (handle.type === "idle" && typeof cancelIdleCallback === "function") cancelIdleCallback(handle.id);
  else clearTimeout(handle.id);
}

function setTouchInput(next) {
  if (isTouchInput === next) return;
  isTouchInput = next;
  if (next) document.body.dataset.touchInput = "true";
  else delete document.body.dataset.touchInput;
}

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
  return state.type === "music" && workDialog.open && !workFlip.classList.contains("is-flipped") && !reducedMotionQuery.matches;
}

function label(item) { return [item.title, item.creator].filter(Boolean).join("，"); }
function monthLabel(item) { return item.type === "book" && item.completedMonth ? `完读日期：${item.completedMonth.replace("-", "年")}月` : ""; }

function showObjectInfo(object) {
  if (!object || state.dragging || object.classList.contains("is-dimmed")) return;
  const item = state.items[Number(object.dataset.index)];
  if (!item) return;
  if (activeInfoObject && activeInfoObject !== object) {
    activeInfoObject.removeAttribute("aria-describedby");
  }
  activeInfoObject = object;
  object.setAttribute("aria-describedby", sharedInfo.id);
  sharedInfoTitle.textContent = item.title;
  sharedInfoCreator.textContent = item.creator ?? "";
  sharedInfoMeta.textContent = [monthLabel(item), ...item.categories].filter(Boolean).join(" · ");
  const left = Number.parseFloat(object.style.getPropertyValue("--left")) || 0;
  const top = Number.parseFloat(object.style.getPropertyValue("--top")) || 0;
  const width = Number.parseFloat(object.style.getPropertyValue("--cover-width")) || 0;
  const ratio = Number.parseFloat(object.style.getPropertyValue("--ratio")) || coverRatio(item.type);
  sharedInfo.style.setProperty("--info-x", `${left + width / 2}px`);
  sharedInfo.style.setProperty("--info-y", `${top + width / ratio + 10}px`);
  sharedInfo.classList.add("is-visible");
}

function hideObjectInfo(object = null) {
  if (object && activeInfoObject !== object) return;
  if (activeInfoObject) {
    activeInfoObject.removeAttribute("aria-describedby");
    activeInfoObject = null;
  }
  sharedInfo.classList.remove("is-visible");
}

function stageViewport(stageTop = stage.offsetTop) {
  return { top: scrollY - stageTop, height: innerHeight };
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

function hydrateObject(object, highPriority = false) {
  const image = object?.firstElementChild;
  if (!image) return null;
  if (highPriority) {
    image.fetchPriority = "high";
    image.loading = "eager";
  }
  if (!image.dataset.src) return image;
  image.src = image.dataset.src;
  image.removeAttribute("data-src");
  coverObserver?.unobserve(object);
  return image;
}

function cancelHydrationWork() {
  hydrationGeneration += 1;
  cancelIdle(hydrationIdleHandle);
  hydrationIdleHandle = 0;
  coverObserver?.disconnect();
  coverObserver = null;
  return hydrationGeneration;
}

function refreshHydration(objects, placements, viewport = stageViewport()) {
  const generation = cancelHydrationWork();
  for (const object of stageObjects) {
    const image = object.firstElementChild;
    if (image) image.fetchPriority = "auto";
  }
  viewportPriorityIndexes(placements, viewport).forEach((index) => hydrateObject(objects[index], true));
  if (typeof IntersectionObserver !== "function") {
    objects.forEach((object) => hydrateObject(object));
    return;
  }
  if (state.mode === "vortex") {
    topVortexLayerIndexes(placements).forEach((index) => hydrateObject(objects[index]));
    return;
  }
  // 首屏同步仅水合当前视口内封面，避免把首屏外数十张图同时塞进初始并发队列。
  placements.forEach((placement, index) => {
    if (placementIntersectsViewportMargin(placement, viewport, 0)) hydrateObject(objects[index]);
  });
  const pending = objects.filter((object) => Boolean(object.firstElementChild?.dataset.src));
  if (!pending.length) return;
  hydrationIdleHandle = scheduleIdle(() => {
    hydrationIdleHandle = 0;
    if (generation !== hydrationGeneration) return;
    coverObserver = new IntersectionObserver((entries) => {
      if (generation !== hydrationGeneration) return;
      entries.forEach((entry) => {
        if (entry.isIntersecting && entry.target.isConnected && stage.contains(entry.target)) hydrateObject(entry.target);
      });
    }, { rootMargin: "50% 0px" });
    for (const object of pending) {
      if (object.firstElementChild?.dataset.src) coverObserver.observe(object);
    }
  });
}

function placementFor(items) {
  const viewport = { width: document.documentElement.clientWidth, height: innerHeight };
  if (state.mode === "tidy") return createTidyLayout(items, viewport, state.type);
  if (state.mode === "vortex") return createVortexLayout(items, viewport, state.type);
  return createScatterLayout(items, viewport, state.seed, state.type);
}

function applyLayout() {
  hideObjectInfo();
  const visible = stageObjects.filter((object) => !object.classList.contains("is-dimmed"));
  const previousMode = stage.dataset.mode || state.mode;
  const previous = visible.map((object) => ({
    top: Number.parseFloat(object.style.getPropertyValue("--top")),
    width: Number.parseFloat(object.style.getPropertyValue("--cover-width")),
    ratio: Number.parseFloat(object.style.getPropertyValue("--ratio")),
    layer: Number.parseFloat(object.style.getPropertyValue("--layer")),
  }));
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
    object.classList.toggle("is-vortex-hidden", state.mode === "vortex" && !nextVortexFront.has(index));
    setObjectPlacement(object, place, animate ? Math.min(index * (state.mode === "vortex" ? 8 : 18), 160) : 0);
  });
  for (const object of stageObjects) {
    if (object.classList.contains("is-dimmed")) object.classList.remove("is-vortex-hidden");
  }
  stage.dataset.mode = state.mode;
  stage.dataset.mediaType = state.type;
  stage.style.height = `${stageHeightFor(layout, state.mode)}px`;
  layoutAction.textContent = layoutLabels[state.mode];
  layoutAction.setAttribute("aria-label", `当前排布：${layoutLabels[state.mode]}，点击换下一种`);
  refreshHydration(visible, layout, viewport);
  clearTimeout(layoutReleaseTimer);
  const duration = state.mode === "scatter" ? 180 : state.mode === "tidy" ? 700 : 900;
  layoutReleaseTimer = setTimeout(() => {
    if (generation !== layoutGeneration) return;
    for (const object of stageObjects) object.classList.remove("is-layout-instant");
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
const canMorph = () => typeof document.startViewTransition === "function" && !reducedMotionQuery.matches;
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
  workCoverToken += 1;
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

function createObject(item, index, placement, visible = true) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = visible ? "media-object is-layout-instant" : "media-object is-layout-instant is-dimmed";
  button.dataset.index = index;
  button.dataset.categories = item.categories.join("|");
  button.setAttribute("aria-label", label(item));
  button.setAttribute("aria-hidden", String(!visible));
  button.tabIndex = visible ? 0 : -1;
  const image = document.createElement("img");
  image.src = COVER_PLACEHOLDER;
  image.dataset.src = item.cover;
  image.alt = label(item);
  image.width = 320;
  image.height = Math.round(320 / coverRatio(item.type));
  image.loading = "lazy";
  image.decoding = "async";
  image.fetchPriority = "auto";
  button.append(image, document.createTextNode(item.title));
  if (placement) setObjectPlacement(button, placement, 0);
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
  const largeCover = item.coverLarge || item.cover;
  const token = ++workCoverToken;
  cover.removeAttribute("srcset");
  cover.removeAttribute("sizes");
  cover.decoding = "async";
  cover.alt = label(item);
  // 先用已缓存的 320w 封面占位，消除切换作品时的旧图闪现，再静默升级 720w。
  cover.src = item.cover;
  if (largeCover && largeCover !== item.cover) {
    const hiRes = new Image();
    hiRes.decoding = "async";
    hiRes.onload = () => {
      if (workCoverToken === token && workDialog.open) cover.src = largeCover;
    };
    hiRes.src = largeCover;
  }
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
  setFlipped(item.type !== "music" && hoverNoneQuery.matches);
  morphOpen(trigger);
}

function setError(message) {
  cancelHydrationWork();
  clearTimeout(layoutReleaseTimer);
  hideObjectInfo();
  stageObjects = [];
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
  hideObjectInfo();
  stageObjects = [];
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

function syncFilterPills(category) {
  filterPanel.querySelectorAll(".filter-pill").forEach((pill) => {
    const active = pill.dataset.category === category;
    pill.classList.toggle("is-active", active);
    pill.setAttribute("aria-pressed", String(active));
  });
}

function render() {
  cancelHydrationWork();
  clearTimeout(layoutReleaseTimer);
  hideObjectInfo();
  // 在改写 DOM 之前读取 stage.offsetTop，避免刚挂载节点就触发强制同步回流。
  const viewport = stageViewport(stage.offsetTop);
  stage.classList.remove("shelf-state");
  const category = state.category;
  const visibleItems = [];
  const visibilityFlags = state.items.map((item) => {
    const visible = category === "全部" || item.categories.includes(category);
    if (visible) visibleItems.push(item);
    return visible;
  });
  const layout = placementFor(visibleItems);
  const nextVortexFront = new Set(state.mode === "vortex" ? topVortexLayerIndexes(layout) : []);
  const objects = [];
  const visibleObjects = [];
  let visibleCursor = 0;
  for (let index = 0; index < state.items.length; index += 1) {
    const visible = visibilityFlags[index];
    const place = visible ? layout[visibleCursor] : null;
    const object = createObject(state.items[index], index, place, visible);
    if (visible) {
      if (state.mode === "vortex" && !nextVortexFront.has(visibleCursor)) {
        object.classList.add("is-vortex-hidden");
      }
      visibleObjects.push(object);
      visibleCursor += 1;
    }
    objects.push(object);
  }
  stageObjects = objects;
  stage.dataset.mode = state.mode;
  stage.dataset.mediaType = state.type;
  stage.style.height = `${stageHeightFor(layout, state.mode)}px`;
  stage.replaceChildren(...objects, sharedInfo);
  document.querySelector("#item-count").textContent = state.items.length;
  layoutAction.textContent = layoutLabels[state.mode];
  layoutAction.setAttribute("aria-label", `当前排布：${layoutLabels[state.mode]}，点击换下一种`);
  updatePageMeta();
  syncFilterPills(category);
  updateFilterActionLabel(category, visibleObjects.length);
  refreshHydration(visibleObjects, layout, viewport);
  stage.setAttribute("aria-busy", "false");
  setShelfActionsEnabled(true);
  const generation = ++layoutGeneration;
  layoutReleaseTimer = setTimeout(() => {
    if (generation !== layoutGeneration) return;
    for (const object of stageObjects) object.classList.remove("is-layout-instant");
  }, 180);
}

function filter(category) {
  state.category = category;
  let matches = 0;
  for (let index = 0; index < stageObjects.length; index += 1) {
    const object = stageObjects[index];
    const item = state.items[index];
    const visible = category === "全部" || item.categories.includes(category);
    if (visible) matches += 1;
    object.classList.toggle("is-dimmed", !visible);
    object.setAttribute("aria-hidden", String(!visible));
    object.tabIndex = visible ? 0 : -1;
  }
  syncFilterPills(category);
  updateFilterActionLabel(category, matches);
  applyLayout();
}

function updateFilterActionLabel(category = state.category, matches = category === "全部" ? state.items.length : state.items.filter((item) => item.categories.includes(category)).length) {
  if (!filterAction) return;
  const mobile = mobileQuery.matches;
  filterAction.textContent = category === "全部" ? "筛选" : mobile ? `筛选 ${matches}` : `${category} ${matches}`;
  filterAction.setAttribute("aria-label", category === "全部" ? "筛选分类" : `当前筛选：${category}，${matches}件作品`);
}

function renderFilters() {
  filterPanel.replaceChildren(...[["全部", state.items.length], ...categoryCounts(state.items)].map(([category, count]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "filter-pill";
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
  for (const object of stageObjects) {
    object.classList.remove("is-picked");
    if (state.picking) object.setAttribute("aria-pressed", "false");
    else object.removeAttribute("aria-pressed");
  }
  document.body.classList.toggle("is-picking", state.picking);
  document.querySelector("#share-action").textContent = state.picking ? "取消" : "分享";
  document.querySelector("#pick-status").hidden = !state.picking;
  document.querySelector("#pick-status .pick-label").firstChild.textContent = `选择五件${typeLabels[state.type]}藏品 `;
  updatePickStatus();
  if (state.picking) requestAnimationFrame(() => stageObjects.find((object) => !object.classList.contains("is-dimmed"))?.focus());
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
    const record = state.items[index];
    const image = new Image();
    image.decoding = "async";
    image.alt = label(record);
    image.src = record.coverLarge || record.cover;
    return { image };
  });
  posterController = controller;
  const timer = setTimeout(() => controller.abort(new Error("海报生成超时，请重试")), 20_000);
  try {
    await Promise.all(items.map(async ({ image }) => {
      if (!image.complete || image.naturalWidth <= 1) await waitForPosterImage(image, signal);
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
  hideObjectInfo();
  const startLeft = Number.parseFloat(object.style.getPropertyValue("--left")) || object.offsetLeft;
  const startTop = Number.parseFloat(object.style.getPropertyValue("--top")) || object.offsetTop;
  const maxLeft = Math.max(stage.clientWidth - object.offsetWidth, 0);
  const maxTop = Math.max(stage.clientHeight - object.offsetHeight, 0);
  const start = { x: event.clientX, y: event.clientY, left: startLeft, top: startTop };
  let latestX = start.x;
  let latestY = start.y;
  let finalLeft = startLeft;
  let finalTop = startTop;
  let dragFrame = 0;
  let moved = false;
  let finished = false;
  const paintDrag = () => {
    dragFrame = 0;
    if (finished) return;
    finalLeft = Math.min(Math.max(start.left + latestX - start.x, 0), maxLeft);
    finalTop = Math.min(Math.max(start.top + latestY - start.y, 0), maxTop);
    object.style.setProperty("--drag-x", `${finalLeft - start.left}px`);
    object.style.setProperty("--drag-y", `${finalTop - start.top}px`);
  };
  const move = (next) => {
    latestX = next.clientX;
    latestY = next.clientY;
    moved ||= Math.hypot(latestX - start.x, latestY - start.y) > 6;
    if (!moved) return;
    state.dragging = true;
    if (!dragFrame) dragFrame = requestAnimationFrame(paintDrag);
  };
  const finish = () => {
    if (finished) return;
    finished = true;
    if (dragFrame) {
      cancelAnimationFrame(dragFrame);
      dragFrame = 0;
    }
    if (moved) {
      finalLeft = Math.min(Math.max(start.left + latestX - start.x, 0), maxLeft);
      finalTop = Math.min(Math.max(start.top + latestY - start.y, 0), maxTop);
      object.style.setProperty("--left", `${finalLeft}px`);
      object.style.setProperty("--top", `${finalTop}px`);
    }
    object.style.removeProperty("--drag-x");
    object.style.removeProperty("--drag-y");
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

function storeLoadedRecords(requestedType, records) {
  const grouped = { book: [], film: [], music: [] };
  for (const item of records) grouped[item.type]?.push(item);
  state.byType[requestedType] = grouped[requestedType];
  for (const type of MEDIA_TYPES) {
    if (type !== requestedType && grouped[type].length > 0 && !state.byType[type]) {
      state.byType[type] = grouped[type];
    }
  }
}

function fetchTypeData(type) {
  if (state.byType[type]) return Promise.resolve(state.byType[type]);
  if (typeLoads.has(type)) return typeLoads.get(type);
  const task = loadMediaData(dataPathForType(type))
    .then((records) => {
      storeLoadedRecords(type, records);
      return state.byType[type];
    })
    .finally(() => {
      typeLoads.delete(type);
    });
  typeLoads.set(type, task);
  return task;
}

function prefetchOtherTypes() {
  if (prefetchScheduled) return;
  prefetchScheduled = true;
  scheduleIdle(() => {
    for (const type of MEDIA_TYPES) {
      if (!state.byType[type] && !typeLoads.has(type)) {
        fetchTypeData(type).catch(() => {});
      }
    }
  }, 1500);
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
  if (loadStatus === "loading" || loadStatus === "error") return;
  if (!state.byType[type]) {
    load(type);
    return;
  }
  state.category = "全部";
  state.mode = "scatter";
  state.seed += 1;
  state.items = state.byType[type];
  renderFilters();
  render();
}

async function load(targetType = state.type) {
  if (loadStatus === "loading" && typeLoads.has(targetType)) return typeLoads.get(targetType);
  loadStatus = "loading";
  closeTransientStates();
  showShelfLoading();
  try {
    let activeType = targetType;
    while (true) {
      await fetchTypeData(activeType);
      if (state.type === activeType || state.byType[state.type]) break;
      activeType = state.type;
    }
    loadStatus = "ready";
    renderType(state.type);
    prefetchOtherTypes();
  } catch (error) {
    loadStatus = "error";
    setError(error instanceof Error ? error.message : "请检查数据文件后重试");
  }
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
  if (button.dataset.action === "retry") load(state.type);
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
stage.addEventListener("pointerover", (event) => {
  if (event.pointerType === "touch") return;
  const object = event.target.closest(".media-object");
  if (object) showObjectInfo(object);
});
stage.addEventListener("pointerout", (event) => {
  const object = event.target.closest(".media-object");
  if (object && !object.contains(event.relatedTarget)) hideObjectInfo(object);
});
stage.addEventListener("focusin", (event) => {
  const object = event.target.closest(".media-object");
  if (!object) return;
  hydrateObject(object);
  if (!isTouchInput) showObjectInfo(object);
});
stage.addEventListener("focusout", (event) => {
  const object = event.target.closest(".media-object");
  if (object) hideObjectInfo(object);
});
stage.addEventListener("click", (event) => { if (event.target.closest('[data-action="retry"]')) load(state.type); });
stage.addEventListener("click", (event) => {
  const object = event.target.closest(".media-object");
  if (!object || state.dragging) return;
  hydrateObject(object);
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
  setTouchInput(event.pointerType === "touch");
}, { capture: true });
document.addEventListener("keydown", () => {
  setTouchInput(false);
}, { capture: true });
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (filterPanel.hidden === false) closeFilter({ restoreFocus: true });
  else if (state.picking) startPicking(false);
  else if (posterDialog?.open) closePoster({ restoreFocus: true });
});
addEventListener("resize", () => {
  const width = document.documentElement.clientWidth;
  if (state.mode !== "vortex" && width === lastViewportWidth) return;
  lastViewportWidth = width;
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (loadStatus !== "ready") return;
    updateFilterActionLabel();
    applyLayout();
  }, 120);
});
load();
