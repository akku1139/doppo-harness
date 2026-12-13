import { describe, it, expect } from "vitest";
import { renderMarkdownSafely } from "../../src/ui/sanitize.js";

interface FakeLink {
  attrs: Record<string, string>;
  setAttribute(name: string, value: string): void;
}

/**
 * Minimal fake DOM element: records what the renderer assigns so we can prove
 * `innerHTML` is never touched when DOMPurify is unavailable.
 */
function makeFakeElement(links: FakeLink[] = []) {
  return {
    assigned: [] as Array<{ prop: "html" | "text"; value: string }>,
    links,
    querySelectorAll(selector: string) {
      return selector === "a[href]" ? links : [];
    },
    set innerHTML(v: string) {
      this.assigned.push({ prop: "html", value: v });
    },
    get innerHTML() {
      return "";
    },
    set textContent(v: string) {
      this.assigned.push({ prop: "text", value: v });
    },
    get textContent() {
      return "";
    },
  };
}

function makeFakeLink(): FakeLink {
  return {
    attrs: {},
    setAttribute(name: string, value: string) {
      this.attrs[name] = value;
    },
  };
}

describe("renderMarkdownSafely", () => {
  it("falls back to textContent (never innerHTML) when DOMPurify is missing", () => {
    const el = makeFakeElement();
    const { usedFallback } = renderMarkdownSafely(
      el,
      '<img src=x onerror="alert(1)">',
      {
        marked: { parse: (s: string) => `<p>${s}</p>` },
        DOMPurify: undefined,
      },
    );

    expect(usedFallback).toBe(true);
    expect(el.assigned.every((a) => a.prop === "text")).toBe(true);
    expect(el.assigned.at(-1)?.value).toContain("<img");
  });

  it("uses sanitized innerHTML when DOMPurify is present", () => {
    const el = makeFakeElement();
    const { usedFallback } = renderMarkdownSafely(el, "# hi", {
      marked: { parse: () => "<h1>hi</h1>" },
      DOMPurify: { sanitize: (html: string) => `<SAFE>${html}</SAFE>` },
    });

    expect(usedFallback).toBe(false);
    expect(el.assigned.at(-1)).toEqual({ prop: "html", value: "<SAFE><h1>hi</h1></SAFE>" });
  });

  it("falls back to textContent when marked is missing", () => {
    const el = makeFakeElement();
    const { usedFallback } = renderMarkdownSafely(el, "plain", {
      marked: undefined,
      DOMPurify: { sanitize: (h: string) => h },
    });
    expect(usedFallback).toBe(true);
    expect(el.assigned.every((a) => a.prop === "text")).toBe(true);
  });

  it("falls back to textContent when marked exists but parse is not a function", () => {
    const el = makeFakeElement();
    const { usedFallback } = renderMarkdownSafely(el, "plain", {
      marked: {} as unknown as { parse(md: string): string },
      DOMPurify: { sanitize: (h: string) => h },
    });
    expect(usedFallback).toBe(true);
    expect(el.assigned.every((a) => a.prop === "text")).toBe(true);
  });

  it("falls back to textContent when DOMPurify exists but sanitize is not a function", () => {
    const el = makeFakeElement();
    const { usedFallback } = renderMarkdownSafely(el, "<b>x</b>", {
      marked: { parse: (s: string) => `<p>${s}</p>` },
      DOMPurify: {} as unknown as { sanitize(html: string): string },
    });
    expect(usedFallback).toBe(true);
    expect(el.assigned.every((a) => a.prop === "text")).toBe(true);
  });

  it("fails closed when marked.parse throws", () => {
    const el = makeFakeElement();
    const { usedFallback } = renderMarkdownSafely(el, "boom", {
      marked: {
        parse: () => {
          throw new Error("parse failed");
        },
      },
      DOMPurify: { sanitize: (h: string) => h },
    });
    expect(usedFallback).toBe(true);
    expect(el.assigned.every((a) => a.prop === "text")).toBe(true);
    expect(el.assigned.at(-1)?.value).toBe("boom");
  });

  it("fails closed when DOMPurify.sanitize throws", () => {
    const el = makeFakeElement();
    const { usedFallback } = renderMarkdownSafely(el, "<b>x</b>", {
      marked: { parse: (s: string) => `<p>${s}</p>` },
      DOMPurify: {
        sanitize: () => {
          throw new Error("sanitize failed");
        },
      },
    });
    expect(usedFallback).toBe(true);
    expect(el.assigned.every((a) => a.prop === "text")).toBe(true);
  });

  it("passes FORBID_TAGS to sanitize", () => {
    const el = makeFakeElement();
    let received: { FORBID_TAGS?: string[] } | undefined;
    const { usedFallback } = renderMarkdownSafely(el, "# hi", {
      marked: { parse: () => "<h1>hi</h1>" },
      DOMPurify: {
        sanitize: (html: string, options?: { FORBID_TAGS?: string[] }) => {
          received = options;
          return html;
        },
      },
    });
    expect(usedFallback).toBe(false);
    expect(received?.FORBID_TAGS).toEqual(
      expect.arrayContaining([
        "form",
        "input",
        "textarea",
        "select",
        "button",
        "style",
        "iframe",
        "object",
        "embed",
      ]),
    );
  });

  it("stays compatible with sanitize mocks that ignore the options argument", () => {
    const el = makeFakeElement();
    const { usedFallback } = renderMarkdownSafely(el, "# hi", {
      marked: { parse: () => "<h1>hi</h1>" },
      DOMPurify: { sanitize: (html: string) => html },
    });
    expect(usedFallback).toBe(false);
    expect(el.assigned.at(-1)).toEqual({ prop: "html", value: "<h1>hi</h1>" });
  });

  it("adds target=_blank and rel=noopener noreferrer to rendered links", () => {
    const link = makeFakeLink();
    const el = makeFakeElement([link]);
    const { usedFallback } = renderMarkdownSafely(el, "[x](https://example.com)", {
      marked: {
        parse: () => '<p><a href="https://example.com">x</a></p>',
      },
      DOMPurify: { sanitize: (h: string) => h },
    });
    expect(usedFallback).toBe(false);
    expect(link.attrs.target).toBe("_blank");
    expect(link.attrs.rel).toBe("noopener noreferrer");
  });

  it("normalizes a missing markdown argument to the empty string", () => {
    const el = makeFakeElement();
    let parsed: unknown;
    const { usedFallback } = renderMarkdownSafely(
      el,
      null as unknown as string,
      {
        marked: {
          parse: (s: string) => {
            parsed = s;
            return "<p></p>";
          },
        },
        DOMPurify: { sanitize: (h: string) => h },
      },
    );
    expect(usedFallback).toBe(false);
    expect(parsed).toBe("");
  });

  it("does not require a querySelectorAll container to render safely", () => {
    const assigned: Array<{ prop: "html" | "text"; value: string }> = [];
    const el = {
      set innerHTML(v: string) {
        assigned.push({ prop: "html", value: v });
      },
      get innerHTML() {
        return "";
      },
      set textContent(v: string) {
        assigned.push({ prop: "text", value: v });
      },
      get textContent() {
        return "";
      },
    };
    const { usedFallback } = renderMarkdownSafely(el, "# hi", {
      marked: { parse: () => "<h1>hi</h1>" },
      DOMPurify: { sanitize: (h: string) => h },
    });
    expect(usedFallback).toBe(false);
    expect(assigned.at(-1)).toEqual({ prop: "html", value: "<h1>hi</h1>" });
  });

  it("still assigns an empty sanitized result (no stale content)", () => {
    const el = makeFakeElement();
    const { usedFallback } = renderMarkdownSafely(el, "x", {
      marked: { parse: () => "<script>bad</script>" },
      DOMPurify: { sanitize: () => "" },
    });
    expect(usedFallback).toBe(false);
    expect(el.assigned.at(-1)).toEqual({ prop: "html", value: "" });
  });

  it("fails closed when sanitize returns a non-string value", () => {
    const el = makeFakeElement();
    const { usedFallback } = renderMarkdownSafely(el, "<b>x</b>", {
      marked: { parse: () => "<p><b>x</b></p>" },
      DOMPurify: {
        sanitize: () => undefined as unknown as string,
      },
    });
    expect(usedFallback).toBe(true);
    expect(el.assigned.every((a) => a.prop === "text")).toBe(true);
  });

  it("fails closed when marked returns a non-string value", () => {
    const el = makeFakeElement();
    const { usedFallback } = renderMarkdownSafely(el, "x", {
      marked: { parse: () => undefined as unknown as string },
      DOMPurify: { sanitize: (h: string) => h },
    });
    expect(usedFallback).toBe(true);
    expect(el.assigned.every((a) => a.prop === "text")).toBe(true);
  });
});
