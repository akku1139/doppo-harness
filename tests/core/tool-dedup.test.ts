import { describe, it, expect } from "vitest";
import {
  duplicateResultMarker,
  ToolCallDeduplicator,
} from "../../src/core/tool-dedup.js";

describe("ToolCallDeduplicator", () => {
  it("detects an identical read within the recent window", () => {
    const d = new ToolCallDeduplicator({ window: 6 });
    d.record("read_file", { path: "a.ts" }, 1);

    const dup = d.findDuplicate("read_file", { path: "a.ts" }, 3);
    expect(dup.duplicate).toBe(true);
    expect(dup.turn).toBe(1);
  });

  it("is insensitive to argument key ordering", () => {
    const d = new ToolCallDeduplicator({ window: 6 });
    d.record("read_file", { path: "a.ts", start: 1 }, 1);

    expect(
      d.findDuplicate("read_file", { start: 1, path: "a.ts" }, 2).duplicate,
    ).toBe(true);
  });

  it("does not dedupe different arguments", () => {
    const d = new ToolCallDeduplicator({ window: 6 });
    d.record("read_file", { path: "a.ts" }, 1);

    expect(d.findDuplicate("read_file", { path: "b.ts" }, 2).duplicate).toBe(
      false,
    );
  });

  it("forgets entries outside the window", () => {
    const d = new ToolCallDeduplicator({ window: 2 });
    d.record("read_file", { path: "a.ts" }, 1);

    expect(d.findDuplicate("read_file", { path: "a.ts" }, 10).duplicate).toBe(
      false,
    );
  });

  it("never dedupes side-effecting tools", () => {
    const d = new ToolCallDeduplicator({ window: 6 });
    d.record("edit_file", { path: "a.ts", search: "x", replace: "y" }, 1);
    d.record("bash", { command: "rm -rf x" }, 1);
    d.record("write_file", { path: "a.ts", content: "z" }, 1);
    d.record(
      "apply_patch",
      { edits: [{ path: "a.ts", search: "x", replace: "y" }] },
      1,
    );

    expect(
      d.findDuplicate("edit_file", { path: "a.ts", search: "x", replace: "y" }, 2)
        .duplicate,
    ).toBe(false);
    expect(d.findDuplicate("bash", { command: "rm -rf x" }, 2).duplicate).toBe(
      false,
    );
    expect(
      d.findDuplicate("write_file", { path: "a.ts", content: "z" }, 2).duplicate,
    ).toBe(false);
    expect(
      d.findDuplicate(
        "apply_patch",
        { edits: [{ path: "a.ts", search: "x", replace: "y" }] },
        2,
      ).duplicate,
    ).toBe(false);
  });

  it("tracks only the most recent occurrence per key", () => {
    const d = new ToolCallDeduplicator({ window: 6 });
    d.record("read_file", { path: "a.ts" }, 1);
    d.record("read_file", { path: "a.ts" }, 4);

    expect(d.findDuplicate("read_file", { path: "a.ts" }, 5).turn).toBe(4);
  });

  it("invalidates earlier reads after a mutating tool runs (no stale results)", () => {
    const d = new ToolCallDeduplicator({ window: 6 });
    d.record("read_file", { path: "a.ts" }, 1);

    // A write to the same file happened in between; re-reading must not be skipped.
    d.recordMutation("write_file", { path: "a.ts", content: "new" }, 2);

    expect(d.findDuplicate("read_file", { path: "a.ts" }, 3).duplicate).toBe(false);
  });

  it("invalidates all reads after any mutation with unknown scope", () => {
    const d = new ToolCallDeduplicator({ window: 6 });
    d.record("read_file", { path: "a.ts" }, 1);

    d.recordMutation("bash", { command: "sed -i s/x/y/ a.ts" }, 2);

    expect(d.findDuplicate("read_file", { path: "a.ts" }, 3).duplicate).toBe(false);
    // A fresh read after the mutation is recorded and dedupes again.
    d.record("read_file", { path: "a.ts" }, 4);
    expect(d.findDuplicate("read_file", { path: "a.ts" }, 5).duplicate).toBe(true);
  });

  it("invalidates directory-wide search caches on a mutation but keeps unrelated reads", () => {
    const d = new ToolCallDeduplicator({ window: 6 });
    d.record("find_files", { pattern: "**/*.ts" }, 1);
    d.record("grep_search", { pattern: "foo" }, 1);
    d.record("read_file", { path: "a.ts" }, 1);

    d.recordMutation("edit_file", { path: "b.ts", search: "x", replace: "y" }, 2);

    expect(d.findDuplicate("find_files", { pattern: "**/*.ts" }, 3).duplicate).toBe(
      false,
    );
    expect(d.findDuplicate("grep_search", { pattern: "foo" }, 3).duplicate).toBe(
      false,
    );
    // read of an unrelated file survives.
    expect(d.findDuplicate("read_file", { path: "a.ts" }, 3).duplicate).toBe(true);
  });

  it("invalidates read_files and repo_overview on mutation and uses normalized path comparison", () => {
    const d = new ToolCallDeduplicator({ window: 6 });
    d.record("read_file", { path: "./a.ts" }, 1);
    d.record("read_file", { path: "sub/a.ts" }, 1);
    d.record("read_files", { paths: ["a.ts", "other.ts"] }, 1);
    d.record("read_files", { paths: ["sub/a.ts"] }, 1);
    d.record("repo_overview", {}, 1);

    d.recordMutation("edit_file", { path: "a.ts", search: "x", replace: "y" }, 2);

    // "./a.ts" matches "a.ts" after path normalization; "sub/a.ts" does NOT.
    expect(d.findDuplicate("read_file", { path: "./a.ts" }, 3).duplicate).toBe(false);
    expect(d.findDuplicate("read_file", { path: "sub/a.ts" }, 3).duplicate).toBe(true);
    // read_files containing a.ts is invalidated; read_files of unrelated paths survives.
    expect(
      d.findDuplicate("read_files", { paths: ["a.ts", "other.ts"] }, 3).duplicate,
    ).toBe(false);
    expect(
      d.findDuplicate("read_files", { paths: ["sub/a.ts"] }, 3).duplicate,
    ).toBe(true);
    // repo_overview is invalidated on any mutation.
    expect(d.findDuplicate("repo_overview", {}, 3).duplicate).toBe(false);

    // apply_patch invalidates only the edited paths in its edits array.
    d.record("read_file", { path: "keep.ts" }, 4);
    d.record("read_file", { path: "patched.ts" }, 4);
    d.recordMutation(
      "apply_patch",
      { edits: [{ path: "patched.ts", search: "a", replace: "b" }] },
      5,
    );
    expect(d.findDuplicate("read_file", { path: "patched.ts" }, 6).duplicate).toBe(false);
    expect(d.findDuplicate("read_file", { path: "keep.ts" }, 6).duplicate).toBe(true);
  });

  it("never dedupes read_memory because write_memory can change it mid-run", () => {
    const d = new ToolCallDeduplicator({ window: 6 });
    d.record("read_memory", {}, 1);
    // A repeat read after the memory was (or may have been) rewritten must run
    // fresh rather than return the "identical earlier output" marker.
    expect(d.findDuplicate("read_memory", {}, 2).duplicate).toBe(false);
    expect(d.findDuplicate("read_memory", {}, 3).duplicate).toBe(false);
  });

  it("returns the English reference marker for a collapsed call", () => {
    const marker = duplicateResultMarker("read_file", 3);
    expect(marker).toContain("[Deduplicated:");
    expect(marker).toContain("Refer to the previous output above.");
  });
});
