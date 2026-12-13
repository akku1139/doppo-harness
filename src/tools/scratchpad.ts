import { z } from "zod";
import type { HarnessTool } from "./registry.js";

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
      ctx.session.setScratchpad(args.content);
      return {
        ok: true,
        output: `scratchpad updated (${args.content.length} chars)`,
      };
    },
  };
}
