export interface SanitizerDeps {
  marked?: { parse(md: string): string } | undefined;
  DOMPurify?: {
    sanitize(html: string, config?: Record<string, unknown>): string;
  } | undefined;
}

/** Minimal link shape used by the defensive post-sanitize hardening pass. */
export interface SanitizedLink {
  getAttribute?: (name: string) => string | null;
  setAttribute?: (name: string, value: string) => void;
  removeAttribute?: (name: string) => void;
}

export interface SanitizeElement {
  innerHTML: string;
  textContent: string;
  querySelectorAll?: (selector: string) => ArrayLike<SanitizedLink>;
}

export interface SanitizeResult {
  usedFallback: boolean;
  html?: string;
}

export function renderMarkdownSafely(
  el: SanitizeElement,
  markdownText: string,
  deps: SanitizerDeps,
): SanitizeResult;

declare global {
  interface Window {
    renderMarkdownSafely?: typeof renderMarkdownSafely;
  }
}
