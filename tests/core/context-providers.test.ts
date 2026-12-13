import { describe, it, expect } from "vitest";
import { ContextManager } from "../../src/core/context-manager.js";
import { Session } from "../../src/core/session.js";
import { defaultGoalState } from "../../src/core/goal-store.js";

describe("GoalContextProvider + MemoryContextProvider (tail injection)", () => {
  const systemPrompt = "SYSTEM-PROMPT-FIXED";

  function history() {
    return [
      { role: "user" as const, content: "作業を開始して" },
      {
        role: "assistant" as const,
        content: null,
        calls: [{ id: "c1", name: "read_file", arguments: '{"path":"a.ts"}' }],
      },
      { role: "tool" as const, id: "c1", name: "read_file", output: "1 | hi" },
    ];
  }

  it("injects goal + memory blocks as one ephemeral tail user message", () => {
    const session = new Session();
    for (const m of history()) session.push(m);
    session.setGoalState({
      goal: "バグを潰す",
      verificationContract: "npm test 全パス",
      status: "working",
      add_task: { title: "再現" },
    });
    session.setProjectMemory("# Memory\n- ビルド: npm run build\n");

    const cm = new ContextManager();
    const { system, messages } = cm.buildPrompt(systemPrompt, session);

    expect(system).toBe(systemPrompt);
    const tail = messages[messages.length - 1];
    expect(tail.role).toBe("user");
    expect(tail.content).toContain("<goal-state>");
    expect(tail.content).toContain("バグを潰す");
    expect(tail.content).toContain("npm test 全パス");
    expect(tail.content).toContain("<project-memory>");
    expect(tail.content).toContain("ビルド: npm run build");
    // The injected tail sits after the tool result, never between assistant
    // calls and their tool message.
    const toolIdx = messages.findIndex((m) => m.role === "tool");
    expect(messages.indexOf(tail!)).toBeGreaterThan(toolIdx);
  });

  it("injects only a headings/size index when memory is long", () => {
    const session = new Session();
    session.push({ role: "user", content: "進めて" });
    const filler = "- " + "x".repeat(1700);
    session.setProjectMemory(`# Memory\n## Build\n${filler}\n## Pitfalls\n- 落とし穴\n`);

    const { messages } = new ContextManager().buildPrompt(systemPrompt, session);
    const tail = messages[messages.length - 1];
    expect(tail.content).toContain("<project-memory index>");
    // The wrapper must be closed with the matching tag name.
    expect(tail.content).toContain("</project-memory>");
    expect(tail.content).not.toContain("</project-memory index>");
    expect(tail.content).toContain("## Build");
    expect(tail.content).toContain("## Pitfalls");
    expect(tail.content).not.toContain("x".repeat(1700));
    expect(tail.content).toContain("read_memory");
  });

  it("emits nothing when goal is untouched and memory is empty", () => {
    const session = new Session();
    for (const m of history()) session.push(m);
    expect(session.goal).toEqual(defaultGoalState());
    const { messages } = new ContextManager().buildPrompt(systemPrompt, session);
    expect(messages).toHaveLength(3);
    expect(messages[messages.length - 1].role).toBe("tool");
  });

  it("injects the /skills skill body at the tail and keeps the prefix stable", () => {
    const session = new Session();
    for (const m of history()) session.push(m);
    const cm = new ContextManager();
    const before = cm.buildPrompt(systemPrompt, session);
    const snapshot = JSON.stringify(session.messages);

    session.setActiveSkill({ name: "demo-skill", content: "# Demo Skill\n1. 手順" });
    const after = cm.buildPrompt(systemPrompt, session);

    expect(after.system).toBe(before.system); // static skill index untouched
    expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
    expect(JSON.stringify(session.messages)).toBe(snapshot);
    const tail = after.messages[after.messages.length - 1];
    expect(tail.content).toContain('<active-skill name="demo-skill">');
    expect(tail.content).toContain("1. 手順");
    session.setActiveSkill({ name: "demo-skill", content: "置き換え後" });
    const replaced = cm.buildPrompt(systemPrompt, session);
    expect(replaced.messages[replaced.messages.length - 1].content).toContain("置き換え後");
  });

  it("keeps the static prefix byte-identical while goal/tasks change mid-run", () => {
    const session = new Session();
    for (const m of history()) session.push(m);
    const cm = new ContextManager();

    const before = cm.buildPrompt(systemPrompt, session);
    const sessionSnapshot = JSON.stringify(session.messages);

    // The agent updates tasks / completes some mid-run (as update_goal_state
    // would), then the next request is built again.
    session.setGoalState({
      goal: "検証を通す",
      status: "working",
      autoContinue: true,
      add_task: { title: "修正" },
      progress: { doing: "実装中" },
    });
    const after = cm.buildPrompt(systemPrompt, session);

    // 1. System prompt: unchanged byte-for-byte (prefix cache stays warm).
    expect(after.system).toBe(before.system);
    // 2. History prefix: identical — the tail block is ephemeral.
    expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages);
    // 3. Session history itself was never mutated by the injection.
    expect(JSON.stringify(session.messages)).toBe(sessionSnapshot);
    // 4. The new tail reflects the updated goal.
    const tail = after.messages[after.messages.length - 1];
    expect(tail.content).toContain("検証を通す");
    expect(tail.content).toContain("実装中");
  });
});
