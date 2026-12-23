import { describe, expect, it } from "vitest";
import { coerceEffort } from "../src/config/model-catalog.js";

describe("coerceEffort", () => {
  it("keeps a supported effort and none", () => {
    expect(coerceEffort("commandcode", "deepseek/deepseek-v4.1-flash", "high")).toBe("high");
    expect(coerceEffort("commandcode", "deepseek/deepseek-v4.1-flash", "none")).toBe("none");
  });

  it("clamps an unsupported middle effort down to the nearest lower level", () => {
    // Command Code's DeepSeek preset omits medium.
    expect(coerceEffort("commandcode", "deepseek/deepseek-v4.1-flash", "medium")).toBe("low");
  });

  it("clamps above the supported ladder to the strongest lower level", () => {
    expect(coerceEffort("commandcode", "deepseek/deepseek-v4.1-flash", "xhigh")).toBe("high");
    expect(coerceEffort("openrouter", "anthropic/claude-3.7-sonnet", "max")).toBe("high");
  });

  it("uses the weakest supported level when no lower candidate exists", () => {
    // The preset starts at low; minimal has no lower non-none candidate.
    expect(coerceEffort("commandcode", "deepseek/deepseek-v4.1-flash", "minimal")).toBe("low");
  });

  it("returns none for invalid efforts or models without effort control", () => {
    expect(coerceEffort("commandcode", "deepseek/deepseek-v4.1-flash", "bogus")).toBe("none");
    expect(coerceEffort("deepseek", "deepseek-reasoner", "high")).toBe("none");
    expect(coerceEffort("unknown-provider", "unknown-model", "high")).toBe("none");
  });
});
