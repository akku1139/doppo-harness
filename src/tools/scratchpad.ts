import { z } from "zod";
import type { HarnessTool } from "./registry.js";

/** Hard cap so the tail-injected scratchpad cannot blow up every prompt turn. */
export const MAX_SCRATCHPAD_CHARS = 16_000;

const ScratchpadInputSchema = z.object({
  content: z.string(),
});

type ScratchpadInput = z.infer<typeof ScratchpadInputSchema>;

/**
 * Allows the agent to maintain a compact working memory injected right before
 * the latest message on each turn.
 */
export function createScratchpadTool(): HarnessTool<ScratchpadInput> {
  return {
    name: "update_scratchpad",
    description:
      "作業メモ（Scratchpad）を更新する。現在の方針・進捗・重要パスを記録し、圧縮後も文脈を維持するために使う。",
    inputSchema: ScratchpadInputSchema,
    async execute(args, ctx) {
      const charCount = Array.from(args.content).length;
      if (charCount > MAX_SCRATCHPAD_CHARS) {
        return {
          ok: false,
          output: `ERROR: scratchpad exceeds the ${MAX_SCRATCHPAD_CHARS} char cap (${charCount} chars). Summarize or trim it and retry.`,
        };
      }
      ctx.session.setScratchpad(args.content);
      return {
        ok: true,
        output: `scratchpad updated (${charCount} chars)`,
      };
    },
  };
}
