import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, copyFile, mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createManifest, promoteLibrary } from "./promote-library.mjs";
import { buildLibrary } from "./build-library.mjs";
import { digest, readProofs, reuseFiles } from "./reuse.mjs";
import { buildSubset, charsetFromMedia, verifyFont } from "./subset-font.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const proofFile = path.join(os.tmpdir(), `shelf-${digest(projectRoot)}.proofs`);
const sourceFont = path.join(projectRoot, "assets/fonts/lxgw-wenkai-regular.ttf");
const committedFont = path.join(projectRoot, "public/fonts/lxgw-wenkai-subset.woff2");

async function exists(target) {
  try {
    await access(target);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

async function prepareFont(candidateRoot, proofs, next) {
  const candidateMedia = path.join(candidateRoot, "data/media.json");
  const candidateFont = path.join(candidateRoot, "public/fonts/lxgw-wenkai-subset.woff2");
  await mkdir(path.dirname(candidateFont), { recursive: true });
  if (await exists(sourceFont)) {
    const charset = charsetFromMedia(JSON.parse(await readFile(candidateMedia, "utf8")));
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(sourceFont)) hash.update(chunk);
    const key = [
      hash.digest("hex"), [...charset].sort().join(""),
      digest(await readFile(new URL("./subset-font.mjs", import.meta.url))),
      execFileSync("ttx", ["--version"], { encoding: "utf8" }).trim(),
    ];
    const result = await reuseFiles(key, [committedFont], [candidateFont], proofs, () =>
      buildSubset({ sourcePath: sourceFont, mediaPath: candidateMedia, outputPath: candidateFont }));
    await verifyFont({ fontPath: candidateFont, mediaPath: candidateMedia });
    next.add(result.proof);
    if (result.reused) process.stdout.write("Reused verified font.\n");
    return;
  }
  const result = await verifyFont({ fontPath: committedFont, mediaPath: candidateMedia });
  await copyFile(committedFont, candidateFont);
  process.stdout.write(`Verified existing WOFF2 for ${result.records} candidate records because source TTF is unavailable.\n`);
}

async function syncLibrary(mode) {
  const candidateRoot = await mkdtemp(path.join(os.tmpdir(), "shelf-candidate-"));
  const controlRoot = await mkdtemp(path.join(os.tmpdir(), "shelf-promotion-"));
  try {
    const proofs = await readProofs(proofFile);
    const next = await buildLibrary(candidateRoot, proofs);
    await prepareFont(candidateRoot, proofs, next);
    const manifest = await createManifest(candidateRoot);
    process.stdout.write(`Candidate manifest PASS: ${manifest.data.size} bytes, ${manifest.covers.length} cover files.\n`);
    // 只缓存成功候选的摘要。旧库内容不一致时下一次会自动重建。
    const temporary = path.join(controlRoot, "proofs");
    try {
      await writeFile(temporary, [...next].join("\n"), { mode: 0o600 });
      await rename(temporary, proofFile);
    } catch (error) {
      process.stderr.write(`Skipped temporary build proofs: ${error.message}\n`);
    }
    if (mode === "check") {
      process.stdout.write("Data check PASS: formal library unchanged.\n");
      return;
    }
    const receipt = await promoteLibrary({
      candidate: candidateRoot,
      projectRoot,
      lock: path.join(projectRoot, ".library-promotion.lock"),
      receipt: path.join(controlRoot, "promotion-receipt.json"),
    });
    process.stdout.write(`Library promotion PASS: data=${receipt.dataSha256} font=${receipt.fontSha256}.\n`);
  } finally {
    await Promise.all([
      rm(candidateRoot, { recursive: true, force: true }),
      rm(controlRoot, { recursive: true, force: true }),
    ]);
  }
}

async function main(argv) {
  if (argv.length !== 1 || !["--check", "--promote"].includes(argv[0])) {
    throw new Error("usage: node scripts/sync-library.mjs --check|--promote");
  }
  await syncLibrary(argv[0] === "--check" ? "check" : "promote");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
