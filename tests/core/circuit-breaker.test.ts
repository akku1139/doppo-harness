import { describe, it, expect } from "vitest";
import {
  CircuitBreaker,
  canonicalizeArgs,
} from "../../src/core/circuit-breaker.js";

describe("circuit-breaker", () => {
  it("canonicalizes object keys regardless of property order", () => {
    expect(canonicalizeArgs({ a: 1, b: { y: 2, x: 3 } })).toBe(
      canonicalizeArgs({ b: { x: 3, y: 2 }, a: 1 }),
    );
  });

  it("trips after 3 consecutive errors for the same tool and args", () => {
    const cb = new CircuitBreaker(3);
    const args1 = { path: "foo.ts", search: "x", replace: "y" };
    const args2 = { replace: "y", search: "x", path: "foo.ts" };

    expect(cb.check("edit_file", args1).tripped).toBe(false);
    expect(cb.recordError("edit_file", args1).tripped).toBe(false);
    expect(cb.recordError("edit_file", args2).tripped).toBe(false);

    const third = cb.recordError("edit_file", args1);
    expect(third.tripped).toBe(true);
    expect(third.count).toBe(3);
    expect(cb.check("edit_file", args2).tripped).toBe(true);
  });

  it("resets consecutive count on success or different tool/args", () => {
    const cb = new CircuitBreaker(3);
    cb.recordError("bash", { command: "bad" });
    cb.recordError("bash", { command: "bad" });
    // Different args resets streak
    cb.recordError("bash", { command: "other" });
    expect(cb.check("bash", { command: "bad" }).count).toBe(0);

    cb.recordError("bash", { command: "bad" });
    cb.recordError("bash", { command: "bad" });
    cb.recordSuccess("bash", { command: "bad" });
    expect(cb.check("bash", { command: "bad" }).count).toBe(0);
    expect(cb.check("bash", { command: "bad" }).tripped).toBe(false);
  });

  it("resets the streak on any successful tool, even with different tool/args", () => {
    const cb = new CircuitBreaker(3);
    cb.recordError("bash", { command: "bad" });
    cb.recordError("bash", { command: "bad" });
    expect(cb.getState()).toEqual({ tripped: false, count: 2, key: 'bash::{"command":"bad"}' });

    // A success on a *different* call must still break the consecutive streak.
    cb.recordSuccess("read_file", { path: "other.txt" });
    expect(cb.check("bash", { command: "bad" }).count).toBe(0);
    expect(cb.getState()).toEqual({ tripped: false, count: 0, key: null });

    // The next failure starts a fresh streak rather than tripping immediately.
    expect(cb.recordError("bash", { command: "bad" }).count).toBe(1);
    expect(cb.check("bash", { command: "bad" }).tripped).toBe(false);
  });
});
