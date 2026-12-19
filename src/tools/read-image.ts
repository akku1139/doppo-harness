import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { HarnessTool } from "./registry.js";
import { resolveReadablePathWithRoot } from "./safety/read-paths.js";
import { readBlockedReason } from "./safety/sensitive-paths.js";

export const READ_IMAGE_MAX_BYTES = 4 * 1024 * 1024; // 4 MB

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const ReadImageInputSchema = z.object({
  path: z.string().trim().min(1).max(1024),
});

type ReadImageInput = z.infer<typeof ReadImageInputSchema>;

/**
 * Loads a local image file (PNG/JPEG/WebP/GIF, <= 4 MB) and returns it as a
 * multimodal image attachment alongside a text summary so vision-capable
 * models can inspect UI screenshots and mockups directly.
 */
export function createReadImageTool(): HarnessTool<ReadImageInput> {
  return {
    name: "read_image",
    description:
      "ワークスペース内の画像ファイル（PNG/JPEG/WebP/GIF、4MB以下）を読み込み、マルチモーダル画像として視覚確認する。",
    inputSchema: ReadImageInputSchema,
    async execute(args, ctx) {
      const { absPath: target, matchedRoot } = resolveReadablePathWithRoot(
        ctx,
        args.path,
      );
      // Sensitive paths (`.git` internals, dotenv secrets, credentials) are
      // refused even when they carry an image extension.
      const blocked = readBlockedReason(target, matchedRoot);
      if (blocked) {
        return { ok: false, output: `ERROR: ${blocked}` };
      }
      const ext = path.extname(target).toLowerCase();
      const mediaType = IMAGE_MIME_BY_EXT[ext];
      if (!mediaType) {
        return {
          ok: false,
          output: `ERROR: unsupported image extension "${ext || "(none)"}" (supported: .png, .jpg, .jpeg, .webp, .gif)`,
        };
      }

      let stat: Awaited<ReturnType<typeof fs.stat>>;
      try {
        stat = await fs.stat(target);
      } catch {
        return { ok: false, output: `ERROR: image file not found: ${target}` };
      }
      if (!stat.isFile()) {
        return { ok: false, output: `ERROR: not a file: ${target}` };
      }
      if (stat.size > READ_IMAGE_MAX_BYTES) {
        return {
          ok: false,
          output: `ERROR: image file too large (${stat.size} bytes > ${READ_IMAGE_MAX_BYTES} bytes limit): ${target}`,
        };
      }

      const buf = await fs.readFile(target);
      const base64 = buf.toString("base64");
      return {
        ok: true,
        output: `Loaded image ${target} (${stat.size} bytes, ${mediaType})`,
        images: [{ mediaType, base64, label: path.basename(target) }],
      };
    },
  };
}
