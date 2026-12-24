import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import sharp from "sharp";
import { digest, reuseFiles } from "./reuse.mjs";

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
const sources = [
  { type: "book", directory: "书影音库/閱讀書單 Book Tracker/書櫃" },
  { type: "film", directory: "书影音库/影" },
  { type: "music", directory: "书影音库/音" },
];

function coverDestination(sourcePath, contents) {
  return coverDestinationName(sourcePath, createHash("sha1").update(contents).digest("hex").slice(0, 12));
}
async function copyCover(sourceCover, build) {
  const { resolvedRoot, coversDirectory } = build;
  const resolvedCover = await realpath(sourceCover);
  const relativeCover = path.relative(resolvedRoot, resolvedCover);
  if (relativeCover.startsWith("..") || path.isAbsolute(relativeCover)) return null;
  const sourceStat = await stat(resolvedCover);
  if (!sourceStat.isFile()) return null;
  const contents = await readFile(resolvedCover);
  const outputName = coverDestination(resolvedCover, contents);
  if (!outputName) return null;
  const dimensions = await sharp(contents).metadata();
  if (!dimensions.width || !dimensions.height) throw new Error("invalid-cover");
  const thumbnailPath = path.join(coversDirectory, `${outputName}-160.webp`);
  const smallPath = path.join(coversDirectory, `${outputName}-320.webp`);
  const largePath = path.join(coversDirectory, `${outputName}-720.webp`);
  const sourceHash = digest(contents);
  const previous = build.seen.get(outputName);
  if (previous && previous.hash !== sourceHash) throw new Error("cover hash collision");
  if (previous) return previous.cover;
  const targets = [thumbnailPath, smallPath, largePath];
  const originals = targets.map((file) => path.join(defaultProjectRoot, "public/covers", path.basename(file)));
  const result = await reuseFiles([build.recipe, sourceHash], originals, targets, build.proofs, async () => {
    await sharp(contents)
      .resize({ width: 320, withoutEnlargement: true })
      .webp({ quality: 82, effort: 4 })
      .toFile(smallPath);
    await sharp(contents)
      .resize({ width: 720, withoutEnlargement: true })
      .webp({ quality: 84, effort: 4 })
      .toFile(largePath);
    await sharp(smallPath)
      .resize({ width: 160, withoutEnlargement: true })
      .webp({ quality: 78 })
      .toFile(thumbnailPath);
  });
  build.next.add(result.proof);
  if (result.reused) build.reused += 1;
  const cover = {
    small: `public/covers/${outputName}-320.webp`,
    large: `public/covers/${outputName}-720.webp`,
    aspectRatio: Number((dimensions.width / dimensions.height).toFixed(6)),
  };
  build.seen.set(outputName, { hash: sourceHash, cover });
  return cover;
}

async function buildSource(source, build) {
  const vaultRoot = resolveVaultRoot();
  const directory = path.join(vaultRoot, source.directory);
  const records = [];
  const report = [];
  for (const filename of (await readdir(directory)).filter((name) => name.endsWith(".md"))) {
    const markdown = await readFile(path.join(directory, filename), "utf8");
    const metadata = parseFrontmatter(markdown);
    const decision = publicationDecision(source.type, metadata);
    if (decision.status === "skip") {
      report.push({ type: source.type, file: filename, ...decision });
      continue;
    }
    if (decision.status === "error") {
      report.push({ type: source.type, file: filename, ...decision });
      continue;
    }
    try {
      const covers = await copyCover(path.resolve(vaultRoot, metadata.封面), build);
      if (!covers) {
        report.push({ type: source.type, file: filename, status: "error", reason: "missing-cover-file" });
        continue;
      }
      records.push({
        ...toPublicMedia(filename, metadata, covers.small, source.type, covers.large, covers.aspectRatio),
        pinned: pinnedRank(metadata),
        ...(source.type === "music" ? { artistRank: artistRank(metadata) } : {}),
        ...(source.type === "film" ? { releaseYear: filmReleaseYear(metadata) } : {}),
      });
      report.push({ type: source.type, file: filename, status: "include", reason: "ready" });
    } catch (error) {
      if (error.code === "ENOENT") report.push({ type: source.type, file: filename, status: "error", reason: "missing-cover-file" });
      else report.push({ type: source.type, file: filename, status: "error", reason: "invalid-cover" });
    }
  }
  return { records, report };
}

export async function buildLibrary(explicitOutputRoot, proofs = new Set()) {
  const outputRoot = explicitOutputRoot || defaultProjectRoot;
  const coversDirectory = path.join(outputRoot, "public/covers");
  const mediaFile = path.join(outputRoot, "data/media.json");
  const build = {
    resolvedRoot: await realpath(resolveVaultRoot()), coversDirectory, proofs,
    recipe: digest(JSON.stringify([sharp.versions, process.arch, process.platform, digest(await readFile(new URL(import.meta.url)))])),
    seen: new Map(), reused: 0, next: new Set(),
  };
  if (explicitOutputRoot && (await readdir(outputRoot)).length > 0) {
    throw new Error(`BUILD_OUTPUT_ROOT must be empty: ${outputRoot}`);
  }
  await mkdir(coversDirectory, { recursive: true });
  await mkdir(path.dirname(mediaFile), { recursive: true });
  const collections = [];
  const reports = [];
  for (const source of sources) {
    const built = await buildSource(source, build);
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
  const temporaryFile = `${mediaFile}.tmp`;
  await writeFile(temporaryFile, `${JSON.stringify(collections, null, 2)}\n`, "utf8");
  await rename(temporaryFile, mediaFile);
  const referenced = new Set(collections.flatMap((item) => [
    path.basename(item.cover).replace("-320.webp", "-160.webp"),
    path.basename(item.cover),
    path.basename(item.coverLarge),
  ]));
  const existingCovers = await readdir(coversDirectory);
  for (const orphan of orphanCoverNames(existingCovers, referenced)) await rm(path.join(coversDirectory, orphan));
  const counts = collections.reduce((result, item) => { result[item.type] = (result[item.type] ?? 0) + 1; return result; }, {});
  process.stdout.write(`Generated ${collections.length} media records (${Object.entries(counts).map(([type, count]) => `${type}=${count}`).join(", ")}).\n`);
  process.stdout.write(`Reused covers: ${build.reused}/${build.seen.size}.\n`);
  return build.next;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await buildLibrary(process.env.BUILD_OUTPUT_ROOT?.trim());
