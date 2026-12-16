/**
 * Minimal, dependency-free markdown renderer seam for the browser client.
 *
 * Renders model/tool output into a container while guaranteeing that untrusted
 * HTML is never written through `innerHTML` unless DOMPurify is actually present.
 * If DOMPurify (or marked) failed to load — offline, CDN blocked, etc. — or if
 * either of them throws — we fail closed and fall back to plain text via
 * `textContent`.
 *
 * @typedef {{ parse(md: string): string } | undefined} MarkedLike
 * @typedef {{ sanitize(html: string, options?: object): string } | undefined} PurifierLike
 * @typedef {{ marked?: MarkedLike, DOMPurify?: PurifierLike }} SanitizerDeps
 */

const FORBIDDEN_TAGS = [
  "form",
  "input",
  "textarea",
  "select",
  "button",
  "style",
  "iframe",
  "object",
  "embed",
];

// Block `id` and `name` attributes so rendered markdown cannot clobber global
// DOM properties (`window.*`, `document.*`) or collide with application element IDs.
const FORBIDDEN_ATTRS = ["id", "name"];

/**
 * @param {{ innerHTML: string, textContent: string }} el
 * @param {string} markdownText
 * @param {SanitizerDeps} deps
 * @returns {{ usedFallback: boolean, html?: string }}
 */
export function renderMarkdownSafely(el, markdownText, deps) {
  const raw = markdownText ?? "";

  // Fail closed unless both halves of the pipeline are actually usable.
  if (!deps.marked || typeof deps.marked.parse !== "function") {
    el.textContent = raw;
    return { usedFallback: true };
  }

  let parsedHtml;
  try {
    parsedHtml = deps.marked.parse(raw);
  } catch {
    el.textContent = raw;
    return { usedFallback: true };
  }
  if (typeof parsedHtml !== "string") {
    el.textContent = raw;
    return { usedFallback: true };
  }

  if (!deps.DOMPurify || typeof deps.DOMPurify.sanitize !== "function") {
    el.textContent = raw;
    return { usedFallback: true };
  }

  let safeHtml;
  try {
    // The second argument is advisory: mocks/stubs that ignore it must still
    // work, but real DOMPurify drops form controls, styles, frames and plugins.
    safeHtml = deps.DOMPurify.sanitize(parsedHtml, {
      FORBID_TAGS: FORBIDDEN_TAGS,
      FORBID_ATTR: FORBIDDEN_ATTRS,
    });
  } catch {
    el.textContent = raw;
    return { usedFallback: true };
  }
  if (typeof safeHtml !== "string") {
    el.textContent = raw;
    return { usedFallback: true };
  }

  el.innerHTML = safeHtml;

  // Harden links where the environment exposes a queryable container. A
  // minimal/mock element without querySelectorAll is still a valid target.
  try {
    const links = el.querySelectorAll?.("a[href]");
    if (links) {
      for (const link of links) {
        link.setAttribute?.("target", "_blank");
        link.setAttribute?.("rel", "noopener noreferrer");
      }
    }
  } catch {
    // Link hardening is best-effort; the sanitized HTML is already in place.
  }

  return { usedFallback: false, html: safeHtml };
}

if (typeof window !== "undefined") {
  window.renderMarkdownSafely = renderMarkdownSafely;
}
