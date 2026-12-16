import type { Msg } from "./types.js";

/** Synthetic tool results used to close a dangling assistant tool-call block. */
export const ABORT_TOOL_RESULT = "[Aborted by user]";
export const INTERRUPTED_TOOL_RESULT = "[Tool execution interrupted]";

export interface PairingRepair {
  messages: Msg[];
  repaired: number;
}

/**
 * Guarantees every `assistant(tool_calls)` block is immediately followed by one
 * `tool` result per call id, so a request can never contain the invalid order
 * `[assistant(tool_calls), user, tool]`.
 *
 * - Tool results found later in the same block (before the next assistant turn)
 *   are relocated to sit directly after the call, in call order.
 * - Missing call ids get a synthetic error result (`reason`).
 * - Orphan `tool` results (no matching call) and duplicate results for the same
 *   call id are dropped and counted in `repaired`.
 * - Intervening non-tool messages are preserved, emitted after the tool block.
 *
 * Pure: returns a new array and never mutates its input.
 */
export function sanitizeToolPairing(
  messages: readonly Msg[],
  reason = INTERRUPTED_TOOL_RESULT,
): PairingRepair {
  const out: Msg[] = [];
  let repaired = 0;
  let i = 0;

  while (i < messages.length) {
    const m = messages[i]!;
    if (m.role !== "assistant" || m.calls.length === 0) {
      if (m.role === "tool") {
        // No assistant(tool_calls) block consumed this result: it is either an
        // orphan or a duplicate of an already-paired call id. Drop it.
        repaired += 1;
      } else {
        out.push(m);
      }
      i += 1;
      continue;
    }

    // Deduplicate duplicate call IDs within a single assistant block so providers
    // never reject duplicate `tool_call_id` entries.
    const seenCallIds = new Set<string>();
    const uniqueCalls: typeof m.calls = [];
    for (const call of m.calls) {
      if (seenCallIds.has(call.id)) {
        repaired += 1;
        continue;
      }
      seenCallIds.add(call.id);
      uniqueCalls.push(call);
    }
    const assistantMsg =
      uniqueCalls.length === m.calls.length ? m : { ...m, calls: uniqueCalls };
    out.push(assistantMsg);

    const wanted = seenCallIds;
    const found = new Map<string, Msg>();
    const between: Msg[] = [];

    let j = i + 1;
    while (j < messages.length && messages[j]!.role !== "assistant") {
      const x = messages[j]!;
      if (x.role === "tool" && wanted.has(x.id) && !found.has(x.id)) {
        found.set(x.id, x);
      } else {
        between.push(x);
      }
      j += 1;
    }

    for (const call of uniqueCalls) {
      const hit = found.get(call.id);
      if (hit) {
        out.push(hit);
      } else {
        out.push({
          role: "tool",
          id: call.id,
          name: call.name,
          output: reason,
        });
        repaired += 1;
      }
    }

    // Tool results left in between are orphans (unknown call id) or duplicates
    // (same id already paired above) and must not be sent.
    for (const x of between) {
      if (x.role === "tool") {
        repaired += 1;
      } else {
        out.push(x);
      }
    }
    i = j;
  }

  return { messages: out, repaired };
}

/**
 * Append-only repair for persisted history: returns synthetic `tool` results for
 * any call in the most recent assistant block that has no matching result and
 * whose block ends the history. Returns `[]` when the tail is already coherent or
 * when a non-tool message follows the assistant (that case is fixed per-request
 * by {@link sanitizeToolPairing} instead).
 */
export function missingTailToolResults(
  messages: readonly Msg[],
  reason: string,
): Msg[] {
  let ai = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role === "assistant") {
      ai = i;
      break;
    }
  }
  if (ai === -1) return [];

  const assistant = messages[ai]!;
  if (assistant.role !== "assistant" || assistant.calls.length === 0) return [];

  const provided = new Set<string>();
  for (let i = ai + 1; i < messages.length; i++) {
    const m = messages[i]!;
    if (m.role === "tool") {
      provided.add(m.id);
    } else {
      return [];
    }
  }

  const additions: Msg[] = [];
  for (const call of assistant.calls) {
    if (!provided.has(call.id)) {
      additions.push({
        role: "tool",
        id: call.id,
        name: call.name,
        output: reason,
      });
    }
  }
  return additions;
}
