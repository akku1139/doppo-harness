export interface SanitizerDeps {
  marked?: { parse(md: string): string } | undefined;
  DOMPurify?: { sanitize(html: string): string } | undefined;
}

export interface SanitizeResult {
  usedFallback: boolean;
  html?: string;
}

export function renderMarkdownSafely(
  el: { innerHTML: string; textContent: string },
  markdownText: string,
  deps: SanitizerDeps,
): SanitizeResult;
