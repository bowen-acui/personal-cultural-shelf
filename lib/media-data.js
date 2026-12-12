const MEDIA_TYPES = new Set(["book", "film", "music"]);

function isRecord(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function deriveCoverLarge(cover) {
  return typeof cover === "string" && cover.endsWith("-320.webp")
    ? `${cover.slice(0, -9)}-720.webp`
    : undefined;
}

export function dataPathForType(type) {
  return MEDIA_TYPES.has(type) ? `data/${type}.json` : "data/media.json";
}

function parseItem(value) {
  if (!isRecord(value) || typeof value.id !== "string" || !MEDIA_TYPES.has(value.type) || typeof value.title !== "string" || typeof value.cover !== "string") return null;
  if (value.rating !== undefined && (!Number.isInteger(value.rating) || value.rating < 1 || value.rating > 5)) return null;
  if (value.type !== "book" && value.rating !== undefined) return null;
  if (value.doubanRating !== undefined && (value.type !== "film" || typeof value.doubanRating !== "number" || value.doubanRating < 0 || value.doubanRating > 10)) return null;
  if (value.coverLarge !== undefined && typeof value.coverLarge !== "string") return null;
  if (value.aspectRatio !== undefined && (typeof value.aspectRatio !== "number" || !Number.isFinite(value.aspectRatio) || value.aspectRatio <= 0)) return null;
  const categories = Array.isArray(value.categories) ? value.categories.filter((category) => typeof category === "string" && category) : [];
  const coverLarge = value.coverLarge ?? deriveCoverLarge(value.cover);
  return {
    ...value,
    ...(coverLarge ? { coverLarge } : {}),
    categories,
  };
}

export function validateMediaData(value) {
  if (!Array.isArray(value)) throw new Error("媒体数据不是数组");
  const records = [];
  const invalid = [];
  // 单条记录格式坏不该让整站白屏：跳过并报出 id，其余照常展示。
  value.forEach((item, index) => {
    const parsed = parseItem(item);
    if (parsed) records.push(parsed);
    else invalid.push(item?.id ?? `#${index}`);
  });
  if (invalid.length) console.warn(`媒体数据包含 ${invalid.length} 条无效记录，已跳过：${invalid.join(", ")}`);
  // 重复 ID 是构建 bug，不是脏数据，该炸就炸。
  if (new Set(records.map((item) => item.id)).size !== records.length) throw new Error("媒体数据包含重复 ID");
  return records;
}

export async function loadMediaData(path = "data/media.json", { timeoutMs = 15_000 } = {}) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    const response = await fetch(path, { signal: controller.signal });
    if (!response.ok) throw new Error(`媒体数据加载失败 (${response.status})`);
    return validateMediaData(await response.json());
  } catch (error) {
    if (timedOut) throw new Error("读取超时，请重试");
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
