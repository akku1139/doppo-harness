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
  "svg",
  "math",
];

// Block `id` and `name` attributes so rendered markdown cannot clobber global
// DOM properties (`window.*`, `document.*`) or collide with application element
// IDs. `style` is blocked so no inline CSS can reposition/obscure app chrome.
const FORBIDDEN_ATTRS = ["id", "name", "style"];

// Defense-in-depth: even when DOMPurify is real, explicitly pin the URI
// schemes it may emit so `javascript:`, `vbscript:`, and `data:text/html`
// links are blocked under any config, including stubbed/minimal builds.
const ALLOWED_URI_REGEXP = /^(?:https?:|mailto:|#|\/)/i;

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
      ALLOWED_URI_REGEXP,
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
  // If DOMPurify was stubbed (or ignored our config), strip any href that
  // still carries a dangerous scheme before the link is ever clickable.
  try {
    const links = el.querySelectorAll?.("a[href]");
    if (links) {
      for (const link of links) {
        const href = typeof link.getAttribute === "function" ? link.getAttribute("href") : null;
        if (typeof href === "string" && href && !isSafeHref(href)) {
          link.removeAttribute?.("href");
        }
        link.setAttribute?.("target", "_blank");
        link.setAttribute?.("rel", "noopener noreferrer");
      }
    }
  } catch {
    // Link hardening is best-effort; the sanitized HTML is already in place.
  }

  return { usedFallback: false, html: safeHtml };
}

/**
 * A link destination is safe when it is explicitly allowed by
 * `ALLOWED_URI_REGEXP`, or is a scheme-less relative reference (which can
 * never execute script). Anything else — `javascript:`, `vbscript:`,
 * `data:text/html`, exotic schemes — is treated as unsafe.
 *
 * ASCII control characters and whitespace are stripped BEFORE the scheme
 * check: browsers ignore `\t`, newlines, and other control bytes inside a
 * URL, so `java\tscript:alert(1)` and `\x01javascript:alert(1)` must be
 * recognized as `javascript:` even under a stubbed/lenient DOMPurify.
 *
 * @param {string} href
 * @returns {boolean}
 */
function isSafeHref(href) {
  const raw = String(href).replace(/[\u0000-\u001F\u007F\s]+/g, "");
  if (ALLOWED_URI_REGEXP.test(raw)) return true;
  // Relative URLs (including `?query`, `#fragment`, `//host/path`) carry no
  // executable scheme. Reject anything that declares one.
  return !/^[a-z][a-z0-9+.-]*:/i.test(raw);
}

if (typeof window !== "undefined") {
  window.renderMarkdownSafely = renderMarkdownSafely;
}
