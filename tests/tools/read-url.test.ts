import { describe, it, expect } from "vitest";
import {
  createReadUrlTool,
  htmlToReadableText,
  isPrivateOrReservedIp,
} from "../../src/tools/read-url.js";
import { Session } from "../../src/core/session.js";

function makeCtx(abortSignal = new AbortController().signal) {
  return { rootDir: process.cwd(), session: new Session(), abortSignal };
}

describe("read_url SSRF and HTML extraction", () => {
  it("detects private, loopback, metadata, and IPv6 reserved addresses", () => {
    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("10.0.0.5")).toBe(true);
    expect(isPrivateOrReservedIp("172.16.1.1")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.1.1")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("fe80::1")).toBe(true);
    expect(isPrivateOrReservedIp("fc00::1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("93.184.216.34")).toBe(false);
    expect(isPrivateOrReservedIp("2606:2800:220:1:248:1893:25c8:1946")).toBe(false);
  });

  it("extracts title and readable text from HTML while stripping scripts/styles", () => {
    const html = `<!doctype html>
      <html>
        <head><title>Docs &amp; Guide</title><style>body{color:red}</style></head>
        <body>
          <script>alert("xss")</script>
          <h1>Hello</h1>
          <p>World &lt;test&gt;</p>
        </body>
      </html>`;
    const parsed = htmlToReadableText(html);
    expect(parsed.title).toBe("Docs & Guide");
    expect(parsed.text).toContain("Hello");
    expect(parsed.text).toContain("World <test>");
    expect(parsed.text).not.toContain("alert");
    expect(parsed.text).not.toContain("color:red");
  });

  it("blocks localhost, non-http protocols, and DNS resolving to private IPs", async () => {
    const tool = createReadUrlTool({
      lookupImpl: async (host) =>
        host === "evil.example"
          ? [{ address: "169.254.169.254" }]
          : [{ address: "93.184.216.34" }],
      fetchImpl: async () => new Response("should not fetch"),
    });

    const r1 = await tool.execute({ url: "http://127.0.0.1:8787/api/settings" }, makeCtx());
    expect(r1.ok).toBe(false);
    expect(r1.output).toContain("SSRF blocked");

    const r2 = await tool.execute({ url: "file:///etc/passwd" }, makeCtx());
    expect(r2.ok).toBe(false);
    expect(r2.output).toContain("unsupported URL protocol");

    const r3 = await tool.execute({ url: "https://evil.example/latest" }, makeCtx());
    expect(r3.ok).toBe(false);
    expect(r3.output).toContain("SSRF blocked");
  });

  it("blocks redirects that hop into loopback/private targets", async () => {
    const tool = createReadUrlTool({
      lookupImpl: async () => [{ address: "93.184.216.34" }],
      fetchImpl: async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://127.0.0.1:8787/api/settings" },
        }),
    });

    const res = await tool.execute({ url: "https://public.example/redirect" }, makeCtx());
    expect(res.ok).toBe(false);
    expect(res.output).toContain("SSRF blocked");
  });

  it("fetches public HTML, rejects binary content, and caps output length", async () => {
    const tool = createReadUrlTool({
      lookupImpl: async () => [{ address: "93.184.216.34" }],
      fetchImpl: async (input) => {
        const u = String(input);
        if (u.endsWith(".png")) {
          return new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }
        return new Response(
          `<html><head><title>API Ref</title></head><body><p>${"a".repeat(2000)}</p></body></html>`,
          { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      },
    });

    const bin = await tool.execute({ url: "https://public.example/a.png" }, makeCtx());
    expect(bin.ok).toBe(false);
    expect(bin.output).toContain("binary content-type");

    const ok = await tool.execute(
      { url: "https://public.example/docs", max_chars: 500 },
      makeCtx(),
    );
    expect(ok.ok).toBe(true);
    expect(ok.output).toContain("Title: API Ref");
    expect(ok.output).toContain("文字省略");
  });

  it("blocks IPv6 NAT64 and IPv4-compatible addresses and handles unclosed HTML tags quickly", () => {
    expect(isPrivateOrReservedIp("64:ff9b::127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("::7f00:1")).toBe(true);
    expect(isPrivateOrReservedIp("::127.0.0.1")).toBe(true);

    const pathological = "<!--".repeat(5000) + "<svg>".repeat(5000) + "<p>ok</p>";
    const start = Date.now();
    htmlToReadableText(pathological);
    expect(Date.now() - start).toBeLessThan(500);
  });
});
