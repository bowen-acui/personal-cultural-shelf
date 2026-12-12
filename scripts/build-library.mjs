import { createHash } from "node:crypto";
import { access, copyFile, link, mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import sharp from "sharp";

import {
  coverDestinationName,
  filmReleaseYear,
  orphanCoverNames,
  parseFrontmatter,
  artistRank,
  pinnedRank,
  publicationDecision,
  resolveVaultRoot,
  sortMediaRecords,
  toPublicMedia,
  validateUniqueRecords,
} from "../lib/build-utils.mjs";

// 纯函数都在 lib/build-utils.mjs，测试只 import 那个文件，因此不装 sharp 也能跑。
// 本文件是唯一 import sharp 的地方——不要从这里转出纯函数，否则耦合会悄悄长回来。

const defaultProjectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const explicitOutputRoot = process.env.BUILD_OUTPUT_ROOT?.trim();
const outputRoot = explicitOutputRoot ? path.resolve(explicitOutputRoot) : defaultProjectRoot;
const coversDirectory = path.join(outputRoot, "public/covers");
const formalCoversDirectory = path.join(defaultProjectRoot, "public/covers");
const dataDirectory = path.join(outputRoot, "data");
const mediaFile = path.join(dataDirectory, "media.json");
const BUILD_CONCURRENCY = 6;

const sources = [
  { type: "book", directory: "Project：存放项目的必要信息/閱讀書單 Book Tracker/書櫃" },
  { type: "film", directory: "Project：存放项目的必要信息/影" },
  { type: "music", directory: "Project：存放项目的必要信息/音" },
];

async function fileExists(target) {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function reuseCachedCover(sourcePath, destinationPath) {
  try {
    await link(sourcePath, destinationPath);
  } catch {
    await copyFile(sourcePath, destinationPath);
  }
}

async function mapConcurrent(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

function coverDestination(sourcePath, contents) {
  return coverDestinationName(sourcePath, createHash("sha1").update(contents).digest("hex").slice(0, 12));
}

async function copyCover(sourceCover, resolvedRoot) {
  const resolvedCover = await realpath(sourceCover);
  const relativeCover = path.relative(resolvedRoot, resolvedCover);
  if (relativeCover.startsWith("..") || path.isAbsolute(relativeCover)) return null;
  const sourceStat = await stat(resolvedCover);
  if (!sourceStat.isFile()) return null;
  const contents = await readFile(resolvedCover);
  const outputName = coverDestination(resolvedCover, contents);
  if (!outputName) return null;
  const smallName = `${outputName}-320.webp`;
  const largeName = `${outputName}-720.webp`;
  const smallPath = path.join(coversDirectory, smallName);
  const largePath = path.join(coversDirectory, largeName);

  // outputName 是内容哈希，同名即同内容：先查目标目录，再复用正式库缓存，命中直接 link/copy 跳过重编码。
  const encodedInOutput = (await Promise.all([fileExists(smallPath), fileExists(largePath)])).every(Boolean);
  if (!encodedInOutput) {
    const formalSmall = path.join(formalCoversDirectory, smallName);
    const formalLarge = path.join(formalCoversDirectory, largeName);
    const cachedInFormal = formalCoversDirectory !== coversDirectory
      && (await Promise.all([fileExists(formalSmall), fileExists(formalLarge)])).every(Boolean);
    if (cachedInFormal) {
      await Promise.all([
        reuseCachedCover(formalSmall, smallPath),
        reuseCachedCover(formalLarge, largePath),
      ]);
    } else {
      const pipeline = sharp(contents);
      const dimensions = await pipeline.metadata();
      if (!dimensions.width || !dimensions.height) throw new Error("invalid-cover");
      await Promise.all([
        pipeline.clone().resize({ width: 320, withoutEnlargement: true }).webp({ quality: 82, effort: 4 }).toFile(smallPath),
        pipeline.clone().resize({ width: 720, withoutEnlargement: true }).webp({ quality: 84, effort: 4 }).toFile(largePath),
      ]);
    }
  }
  return {
    small: `public/covers/${smallName}`,
    large: `public/covers/${largeName}`,
  };
}

async function buildSource(source, vaultRoot, resolvedRoot) {
  const directory = path.join(vaultRoot, source.directory);
  const filenames = (await readdir(directory)).filter((name) => name.endsWith(".md")).sort();
  const entries = await mapConcurrent(filenames, BUILD_CONCURRENCY, async (filename) => {
    const markdown = await readFile(path.join(directory, filename), "utf8");
    const metadata = parseFrontmatter(markdown);
    const decision = publicationDecision(source.type, metadata);
    if (decision.status === "skip" || decision.status === "error") {
      return { record: null, report: { type: source.type, file: filename, ...decision } };
    }
    try {
      const covers = await copyCover(path.resolve(vaultRoot, metadata.封面), resolvedRoot);
      if (!covers) {
        return { record: null, report: { type: source.type, file: filename, status: "error", reason: "missing-cover-file" } };
      }
      const record = {
        ...toPublicMedia(filename, metadata, covers.small, source.type),
        pinned: pinnedRank(metadata),
        ...(source.type === "music" ? { artistRank: artistRank(metadata) } : {}),
        ...(source.type === "film" ? { releaseYear: filmReleaseYear(metadata) } : {}),
      };
      return { record, report: { type: source.type, file: filename, status: "include", reason: "ready" } };
    } catch (error) {
      if (error.code === "ENOENT") {
        return { record: null, report: { type: source.type, file: filename, status: "error", reason: "missing-cover-file" } };
      }
      return { record: null, report: { type: source.type, file: filename, status: "error", reason: "invalid-cover" } };
    }
  });
  return {
    records: entries.filter((entry) => entry.record).map((entry) => entry.record),
    report: entries.map((entry) => entry.report),
  };
}

async function writeAtomicJson(filePath, value) {
  const temporaryFile = `${filePath}.tmp`;
  await writeFile(temporaryFile, JSON.stringify(value), "utf8");
  await rename(temporaryFile, filePath);
}

async function buildLibrary() {
  if (explicitOutputRoot && (await readdir(outputRoot)).length > 0) {
    throw new Error(`BUILD_OUTPUT_ROOT must be empty: ${outputRoot}`);
  }
  await mkdir(coversDirectory, { recursive: true });
  await mkdir(dataDirectory, { recursive: true });
  const vaultRoot = resolveVaultRoot();
  const resolvedRoot = await realpath(vaultRoot);
  const collections = [];
  const reports = [];
  for (const source of sources) {
    const built = await buildSource(source, vaultRoot, resolvedRoot);
    collections.push(...built.records);
    reports.push(...built.report);
  }
  const included = reports.filter((item) => item.status === "include").length;
  const skipped = reports.filter((item) => item.status === "skip").length;
  const errors = reports.filter((item) => item.status === "error");
  process.stdout.write(`Source audit: included=${included} skipped=${skipped} errors=${errors.length}\n`);
  errors.forEach((item) => process.stdout.write(`ERROR ${item.type}/${item.file} ${item.reason}\n`));
  if (errors.length > 0) throw new Error(`Source audit failed with ${errors.length} blocking error(s)`);
  validateUniqueRecords(collections);
  sortMediaRecords(collections);
  for (const record of collections) {
    delete record.pinned;
    delete record.artistRank;
    delete record.releaseYear;
  }
  await Promise.all([
    writeAtomicJson(mediaFile, collections),
    ...["book", "film", "music"].map((type) =>
      writeAtomicJson(path.join(dataDirectory, `${type}.json`), collections.filter((item) => item.type === type)),
    ),
  ]);
  const referenced = new Set(collections.flatMap((item) => {
    const small = path.basename(item.cover);
    const large = item.coverLarge ? path.basename(item.coverLarge) : small.replace(/-320\.webp$/, "-720.webp");
    return [small, large];
  }));
  const existingCovers = await readdir(coversDirectory);
  await Promise.all(orphanCoverNames(existingCovers, referenced).map((orphan) => rm(path.join(coversDirectory, orphan))));
  const counts = collections.reduce((result, item) => { result[item.type] = (result[item.type] ?? 0) + 1; return result; }, {});
  process.stdout.write(`Generated ${collections.length} media records (${Object.entries(counts).map(([type, count]) => `${type}=${count}`).join(", ")}).\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildLibrary();
