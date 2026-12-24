import { createHash } from "node:crypto";
import { lstat, readFile, writeFile } from "node:fs/promises";

export function digest(contents) {
  return createHash("sha256").update(contents).digest("base64url");
}

// 每个凭据只对应一组确定的输入和输出。临时记录丢失时按冷构建处理。
export async function readProofs(file) {
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.uid !== process.getuid?.()) return new Set();
    return new Set((await readFile(file, "utf8")).split("\n"));
  } catch {
    return new Set();
  }
}

export async function reuseFiles(key, sources, targets, proofs, generate) {
  const proofFor = (files) => digest(JSON.stringify([key, ...files.map(digest)]));
  if (proofs.size) {
    const files = await Promise.all(sources.map(async (file) => {
      if (!(await lstat(file)).isFile()) return null;
      return readFile(file);
    })).catch(() => null);
    if (files?.every(Boolean)) {
      const proof = proofFor(files);
      if (proofs.has(proof)) {
        // 写入刚刚校验的字节，不能在校验后重新从可能已替换的正式库复制。
        await Promise.all(targets.map((file, index) => writeFile(file, files[index])));
        return { proof, reused: true };
      }
    }
  }
  await generate();
  return { proof: proofFor(await Promise.all(targets.map((file) => readFile(file)))), reused: false };
}
