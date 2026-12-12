const searchHaystacks = new WeakMap();

function searchHaystack(item) {
  let cached = searchHaystacks.get(item);
  if (cached !== undefined) return cached;
  cached = [item.title, item.creator, ...(item.categories ?? [])]
    .filter(Boolean)
    .join(" ")
    .toLocaleLowerCase("zh-CN");
  searchHaystacks.set(item, cached);
  return cached;
}

export function filterCatalog(items, search = "", category = "全部") {
  const query = search.trim().toLocaleLowerCase("zh-CN");
  const matchAllCategories = category === "全部";
  if (matchAllCategories && !query) return items.slice();
  return items.filter((item) => {
    if (!matchAllCategories && !item.categories?.includes(category)) return false;
    return !query || searchHaystack(item).includes(query);
  });
}

export function categoryCounts(items) {
  const counts = new Map();
  for (const item of items) {
    for (const category of item.categories ?? []) {
      counts.set(category, (counts.get(category) ?? 0) + 1);
    }
  }
  return [...counts].sort(([left, leftCount], [right, rightCount]) =>
    rightCount - leftCount || left.localeCompare(right, "zh-CN"),
  );
}

export function toggleCategory(current, selected) {
  return current === selected ? "全部" : selected;
}
