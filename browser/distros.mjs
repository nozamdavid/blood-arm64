import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, stat } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Image IDs, lengths and digests from the SDK release pinned in package-lock.
export const images = {
  alpine: { title: "Alpine 3.24.4", size: 4046848, sha256: "562fe5903b78ff621cb06ba89c16a07a62eb951fbbad3a2873975a09541c28bc" },
  debian: { title: "Debian 13.7", size: 77791232, sha256: "15c80aff5089bf6cbcd82964bcecafa1bea5086aa526170bcbd4974b947cdf78" },
};
const dir = fileURLToPath(new URL("../build/browser/images/", import.meta.url));
export const imagePath = name => resolve(dir, name + ".erofs");
export async function verifiedImages() {
  const available = {};
  for (const [name, image] of Object.entries(images)) {
    const file = imagePath(name);
    try {
      if ((await stat(file)).size !== image.size ||
          createHash("sha256").update(await readFile(file)).digest("hex") !== image.sha256) {
        throw Error("Image verification failed for " + name);
      }
      available[name] = image;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
    }
  }
  return available;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { fetchDistro } = await import("unkernel/node");
  await mkdir(dir, { recursive: true });
  for (const [name, image] of Object.entries(images)) {
    const file = await fetchDistro(name);
    const tmp = imagePath(name) + ".part";
    await copyFile(file, tmp);
    if (createHash("sha256").update(await readFile(tmp)).digest("hex") !== image.sha256) {
      throw Error("Wrong image for " + name);
    }
    await rename(tmp, imagePath(name));
    console.log("Installed", image.title);
  }
}
