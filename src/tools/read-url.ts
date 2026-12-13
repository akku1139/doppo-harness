import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Readable } from "node:stream";
import zlib from "node:zlib";
import { z } from "zod";
import { capOutput } from "./bash.js";
import type { HarnessTool } from "./registry.js";

export const READ_URL_DEFAULT_TIMEOUT_MS = 15_000;
export const READ_URL_DEFAULT_MAX_CHARS = 16_000;
export const READ_URL_MAX_BYTES = 2 * 1024 * 1024;
export const READ_URL_MAX_REDIRECTS = 5;
const HTML_PARSE_MAX_CHARS = 512 * 1024;

const ReadUrlInputSchema = z.object({
  url: z.string().min(1),
  max_chars: z.number().int().min(500).max(32_000).optional(),
  timeout_ms: z.number().int().min(1_000).max(30_000).optional(),
});

type ReadUrlInput = z.infer<typeof ReadUrlInputSchema>;

export interface ReadUrlDeps {
  fetchImpl?: typeof fetch;
  lookupImpl?: (hostname: string) => Promise<Array<{ address: string }>>;
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata",
]);

function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // multicast + reserved
  return false;
}

/**
 * Returns true if `ip` is a loopback, private, link-local, multicast, or
 * reserved address that must not be fetched by `read_url` (SSRF defense).
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const version = net.isIP(ip);
  if (version === 4) return isPrivateIpv4(ip);
  if (version === 6) {
    // Strip zone index if present (e.g. fe80::1%eth0)
    const clean = ip.split("%")[0] ?? ip;
    if (clean === "::" || clean === "::1") return true;
    // NAT64 well-known / local-use prefixes (64:ff9b::/96, 64:ff9b:1::/48)
    if (/^64:ff9b(?::1)?:/.test(clean)) return true;
    // IPv4-mapped IPv6 (::ffff:a.b.c.d or ::ffff:xxxx:yyyy)
    const mappedV4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(clean);
    if (mappedV4) return isPrivateIpv4(mappedV4[1]!);
    const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(clean);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1]!, 16);
      const lo = parseInt(mappedHex[2]!, 16);
      return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
    }
    // Deprecated IPv4-compatible IPv6 (::a.b.c.d or ::xxxx:yyyy or ::xxxx)
    const compatV4 = /^::(\d+\.\d+\.\d+\.\d+)$/.exec(clean);
    if (compatV4) return isPrivateIpv4(compatV4[1]!);
    const compatHex = /^::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(clean);
    if (compatHex) {
      const hi = parseInt(compatHex[1]!, 16);
      const lo = parseInt(compatHex[2]!, 16);
      return isPrivateIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
    }
    if (/^::[0-9a-f]{1,4}$/.test(clean)) return true;
    const firstHextet = parseInt((clean.split(":")[0] || "0"), 16);
    if (!Number.isNaN(firstHextet)) {
      if ((firstHextet & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
      if ((firstHextet & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
      if ((firstHextet & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    }
    return false;
  }
  return true;
}

interface VerifiedTarget {
  url: URL;
  pinnedAddress: string;
  pinnedFamily: 4 | 6;
}

async function assertSafeUrl(
  rawUrl: string,
  lookupImpl: (hostname: string) => Promise<Array<{ address: string }>>,
): Promise<VerifiedTarget> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`invalid URL: ${rawUrl}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`unsupported URL protocol: ${parsed.protocol}`);
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host) {
    throw new Error("URL hostname is empty");
  }
  if (
    BLOCKED_HOSTNAMES.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new Error(`SSRF blocked: private/local hostname "${host}" is not allowed`);
  }
  const ipVersion = net.isIP(host);
  if (ipVersion !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error(`SSRF blocked: private/reserved IP "${host}" is not allowed`);
    }
    return { url: parsed, pinnedAddress: host, pinnedFamily: ipVersion as 4 | 6 };
  }

  let addresses: Array<{ address: string }>;
  try {
    addresses = await lookupImpl(host);
  } catch (err) {
    throw new Error(
      `DNS lookup failed for "${host}": ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!addresses || addresses.length === 0) {
    throw new Error(`DNS lookup returned no addresses for "${host}"`);
  }
  for (const entry of addresses) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new Error(
        `SSRF blocked: "${host}" resolved to private/reserved IP "${entry.address}"`,
      );
    }
  }
  const firstAddr = addresses[0]!.address;
  const family = net.isIP(firstAddr);
  if (family !== 4 && family !== 6) {
    throw new Error(`DNS lookup returned invalid IP "${firstAddr}" for "${host}"`);
  }
  return { url: parsed, pinnedAddress: firstAddr, pinnedFamily: family };
}

/**
 * Performs an HTTP(S) GET pinned to the already-validated IP address so a
 * TTL=0 DNS rebinding attack cannot swap the destination between lookup and connect.
 */
function pinnedHttpGet(
  target: VerifiedTarget,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const isHttps = target.url.protocol === "https:";
    const mod = isHttps ? https : http;
    const req = mod.request(
      {
        protocol: target.url.protocol,
        hostname: target.url.hostname.replace(/^\[|\]$/g, ""),
        port: target.url.port || (isHttps ? 443 : 80),
        path: `${target.url.pathname}${target.url.search}`,
        method: "GET",
        headers: {
          ...headers,
          "Accept-Encoding": "gzip, deflate, br",
        },
        signal,
        ...(isHttps
          ? { servername: target.url.hostname.replace(/^\[|\]$/g, "") }
          : {}),
        lookup: (_hostname, opts, cb) => {
          if (opts && typeof opts === "object" && (opts as { all?: boolean }).all) {
            (
              cb as unknown as (
                err: null,
                addresses: Array<{ address: string; family: number }>,
              ) => void
            )(null, [{ address: target.pinnedAddress, family: target.pinnedFamily }]);
            return;
          }
          cb(null, target.pinnedAddress, target.pinnedFamily);
        },
      },
      (res) => {
        const resHeaders = new Headers();
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          if (Array.isArray(v)) {
            for (const item of v) resHeaders.append(k, item);
          } else {
            resHeaders.set(k, v);
          }
        }
        const encoding = (res.headers["content-encoding"] ?? "").toLowerCase().trim();
        let bodyStream: NodeJS.ReadableStream = res;
        if (encoding === "gzip") {
          bodyStream = res.pipe(zlib.createGunzip());
        } else if (encoding === "deflate") {
          bodyStream = res.pipe(zlib.createInflate());
        } else if (encoding === "br") {
          bodyStream = res.pipe(zlib.createBrotliDecompress());
        }
        const status = res.statusCode ?? 0;
        const noBodyStatus = status === 204 || status === 304 || (status >= 300 && status < 400);
        const webStream = noBodyStatus
          ? null
          : (Readable.toWeb(bodyStream as Readable) as unknown as ReadableStream<Uint8Array>);
        if (noBodyStatus) {
          res.resume();
        }
        resolve(
          new Response(webStream, {
            status,
            statusText: res.statusMessage ?? "",
            headers: resHeaders,
          }),
        );
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec) => {
      const cp = Number(dec);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : "";
    })
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff
        ? String.fromCodePoint(cp)
        : "";
    });
}

/** Linear-time removal of `<!-- ... -->` comments to avoid regex backtracking. */
function stripHtmlComments(input: string): string {
  let out = "";
  let idx = 0;
  while (idx < input.length) {
    const start = input.indexOf("<!--", idx);
    if (start === -1) {
      out += input.slice(idx);
      break;
    }
    out += input.slice(idx, start) + " ";
    const end = input.indexOf("-->", start + 4);
    if (end === -1) break;
    idx = end + 3;
  }
  return out;
}

/** Linear-time removal of `<tag ...>...</tag>` blocks (script/style/svg/etc.). */
function stripBlockTags(input: string, tags: readonly string[]): string {
  let current = input;
  for (const tag of tags) {
    const lower = current.toLowerCase();
    const openNeedle = `<${tag}`;
    const closeNeedle = `</${tag}`;
    let out = "";
    let idx = 0;
    while (idx < current.length) {
      const start = lower.indexOf(openNeedle, idx);
      if (start === -1) {
        out += current.slice(idx);
        break;
      }
      const nextCh = lower[start + openNeedle.length];
      if (nextCh && /[a-z0-9_-]/.test(nextCh)) {
        out += current.slice(idx, start + openNeedle.length);
        idx = start + openNeedle.length;
        continue;
      }
      out += current.slice(idx, start) + " ";
      const closeStart = lower.indexOf(closeNeedle, start + openNeedle.length);
      if (closeStart === -1) break;
      const closeEnd = lower.indexOf(">", closeStart + closeNeedle.length);
      if (closeEnd === -1) break;
      idx = closeEnd + 1;
    }
    current = out;
  }
  return current;
}

/** Converts HTML into readable plain text while stripping scripts/styles/tags. */
export function htmlToReadableText(rawHtml: string): { title: string; text: string } {
  const html =
    rawHtml.length > HTML_PARSE_MAX_CHARS
      ? rawHtml.slice(0, HTML_PARSE_MAX_CHARS)
      : rawHtml;
  const titleMatch = /<title[^>]*>([^<]{0,512})<\/title>/i.exec(html);
  const title = titleMatch
    ? decodeHtmlEntities(titleMatch[1]!.replace(/\s+/g, " ").trim())
    : "";

  const withoutComments = stripHtmlComments(html);
  const withoutBlocks = stripBlockTags(withoutComments, [
    "script",
    "style",
    "noscript",
    "svg",
    "template",
  ]);
  const stripped = withoutBlocks
    .replace(/<(br|hr)\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article|header|footer|pre|blockquote)>/gi, "\n")
    .replace(/<[^>]{1,2048}>/g, " ");

  const text = decodeHtmlEntities(stripped)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n[ \t]+/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, text };
}

const BINARY_CONTENT_TYPES = [
  "image/",
  "audio/",
  "video/",
  "font/",
  "application/octet-stream",
  "application/pdf",
  "application/zip",
  "application/gzip",
  "application/wasm",
];

function detectCharset(contentType: string, headBytes: Buffer): string {
  const headerMatch = /charset\s*=\s*["']?([a-zA-Z0-9._-]+)["']?/i.exec(contentType);
  if (headerMatch?.[1]) return headerMatch[1].trim();
  const headAscii = headBytes.subarray(0, 4096).toString("latin1");
  const metaCharset =
    /<meta\s+[^>]*charset\s*=\s*["']?([a-zA-Z0-9._-]+)["']?/i.exec(headAscii);
  if (metaCharset?.[1]) return metaCharset[1].trim();
  return "utf-8";
}

function decodeBytes(bytes: Buffer, contentType: string): string {
  const charset = detectCharset(contentType, bytes);
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

async function readBoundedBody(
  res: Response,
  maxBytes: number,
  contentType: string,
): Promise<{ text: string; truncatedBytes: boolean }> {
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) {
      return {
        text: decodeBytes(buf.subarray(0, maxBytes), contentType),
        truncatedBytes: true,
      };
    }
    return { text: decodeBytes(buf, contentType), truncatedBytes: false };
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncatedBytes = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) chunks.push(value.subarray(0, remaining));
        truncatedBytes = true;
        await reader.cancel().catch(() => undefined);
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }

  const combined = Buffer.concat(chunks);
  return { text: decodeBytes(combined, contentType), truncatedBytes };
}

export function createReadUrlTool(deps: ReadUrlDeps = {}): HarnessTool<ReadUrlInput> {
  const injectedFetch = deps.fetchImpl;
  const lookupImpl =
    deps.lookupImpl ??
    ((hostname: string) => dns.lookup(hostname, { all: true }));

  return {
    name: "read_url",
    description:
      "公開Webページ（http/https）の内容を取得して読みやすいテキストで返す。公式ドキュメントやAPI仕様の確認に使用する。ローカル/プライベートIPへのアクセスは拒否される。",
    inputSchema: ReadUrlInputSchema,
    async execute(args, ctx) {
      if (ctx.abortSignal.aborted) {
        return { ok: false, output: "ERROR: read_url: aborted" };
      }

      const maxChars = args.max_chars ?? READ_URL_DEFAULT_MAX_CHARS;
      const timeoutMs = args.timeout_ms ?? READ_URL_DEFAULT_TIMEOUT_MS;
      const ac = new AbortController();
      const onParentAbort = () => ac.abort();
      ctx.abortSignal.addEventListener("abort", onParentAbort, { once: true });
      const timer = setTimeout(() => ac.abort(), timeoutMs);

      try {
        let target = await assertSafeUrl(args.url, lookupImpl);
        let response: Response | null = null;
        const requestHeaders = {
          "User-Agent": "doppo-harness/0.6 (read_url)",
          Accept: "text/html, text/plain, text/markdown, application/json;q=0.9, */*;q=0.1",
        };

        for (let hop = 0; hop <= READ_URL_MAX_REDIRECTS; hop++) {
          const res = injectedFetch
            ? await injectedFetch(target.url.toString(), {
                method: "GET",
                redirect: "manual",
                signal: ac.signal,
                headers: requestHeaders,
              })
            : await pinnedHttpGet(target, requestHeaders, ac.signal);

          if (res.status >= 300 && res.status < 400) {
            const loc = res.headers.get("location");
            await res.body?.cancel().catch(() => undefined);
            if (!loc) {
              return {
                ok: false,
                output: `ERROR: read_url: redirect (${res.status}) missing Location header`,
              };
            }
            if (hop === READ_URL_MAX_REDIRECTS) {
              return {
                ok: false,
                output: `ERROR: read_url: too many redirects (>${READ_URL_MAX_REDIRECTS})`,
              };
            }
            const nextUrl = new URL(loc, target.url);
            target = await assertSafeUrl(nextUrl.toString(), lookupImpl);
            continue;
          }

          response = res;
          break;
        }

        if (!response) {
          return { ok: false, output: "ERROR: read_url: no response received" };
        }

        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          return {
            ok: false,
            output: `ERROR: read_url: HTTP ${response.status} ${response.statusText} (${target.url.toString()})`,
          };
        }

        const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
        if (BINARY_CONTENT_TYPES.some((prefix) => contentType.startsWith(prefix))) {
          await response.body?.cancel().catch(() => undefined);
          return {
            ok: false,
            output: `ERROR: read_url: binary content-type "${contentType}" is not supported`,
          };
        }

        const { text: rawBody, truncatedBytes } = await readBoundedBody(
          response,
          READ_URL_MAX_BYTES,
          contentType,
        );

        let title = "";
        let bodyText = rawBody.replace(/^\uFEFF/, "");
        if (contentType.includes("text/html") || /^\s*<!doctype\s+html/i.test(bodyText)) {
          const parsed = htmlToReadableText(bodyText);
          title = parsed.title;
          bodyText = parsed.text;
        }

        const capped = capOutput(bodyText, maxChars);
        const headerLines = [
          `URL: ${target.url.toString()}`,
          `Status: ${response.status}`,
        ];
        if (title) headerLines.push(`Title: ${title}`);
        if (truncatedBytes) {
          headerLines.push(`Note: response body capped at ${READ_URL_MAX_BYTES} bytes`);
        }
        return {
          ok: true,
          output: `${headerLines.join("\n")}\n\n${capped.text || "(empty body)"}`,
        };
      } catch (err) {
        if (ctx.abortSignal.aborted) {
          return { ok: false, output: "ERROR: read_url: aborted" };
        }
        if (ac.signal.aborted) {
          return {
            ok: false,
            output: `ERROR: read_url: timed out after ${Math.round(timeoutMs / 1000)}s`,
          };
        }
        return {
          ok: false,
          output: `ERROR: read_url: ${err instanceof Error ? err.message : String(err)}`,
        };
      } finally {
        clearTimeout(timer);
        ctx.abortSignal.removeEventListener("abort", onParentAbort);
      }
    },
  };
}
