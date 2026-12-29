import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { parseSafeParentOrigin } from "@/components/embed-height-reporter";
import {
  countCommentTreeNodes,
  filterTreeByPageUrl,
  mergePageThreadNodes,
  parseSafePageUrl,
  resolveSafeDomainPageUrl,
} from "@/components/embed-readonly-thread";
import { isPrivateOrIntranetHost } from "@/components/protocol-embed/ProtocolEmbedClient";
import type { CommentNode } from "@/lib/comments";

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const EMBED_JS_PATH = path.join(REPO_ROOT, "public", "embed.js");
const WP_PHP_PATH = path.join(
  REPO_ROOT,
  "integrations",
  "wordpress",
  "comment-protocol.php",
);
const PROTOCOL_EMBED_CLIENT_PATH = path.join(
  REPO_ROOT,
  "src",
  "components",
  "protocol-embed",
  "ProtocolEmbedClient.tsx",
);
const EMBED_HEIGHT_REPORTER_PATH = path.join(
  REPO_ROOT,
  "src",
  "components",
  "embed-height-reporter.tsx",
);
const APP_AUTH_CONTEXT_PATH = path.join(
  REPO_ROOT,
  "src",
  "components",
  "app-auth-context.tsx",
);

function runEmbedJs(opts: {
  pageHostname?: string;
  pageHref?: string;
  scriptSrc?: string;
  attrs?: Record<string, string>;
}) {
  const code = fs.readFileSync(EMBED_JS_PATH, "utf8");
  const attrs = new Map<string, string>(Object.entries(opts.attrs ?? {}));
  const createdIframes: Array<{
    src: string;
    title: string;
    loading: string;
    style: Record<string, string>;
    attrs: Map<string, string>;
    listeners: Map<string, Array<(...args: unknown[]) => void>>;
    contentWindow: { postMessage: ReturnType<typeof vi.fn> };
    setAttribute: (k: string, v: string) => void;
    getAttribute: (k: string) => string | null;
    addEventListener: (ev: string, fn: (...args: unknown[]) => void) => void;
  }> = [];
  const windowListeners = new Map<string, Array<(ev: unknown) => void>>();

  const scriptEl = {
    src: opts.scriptSrc ?? "https://commentprotocol.com/embed.js",
    getAttribute: (k: string) => attrs.get(k) ?? null,
    setAttribute: (k: string, v: string) => {
      attrs.set(k, String(v));
    },
    parentNode: {
      insertBefore: vi.fn(),
    },
    nextSibling: null,
  };

  const sandboxWindow = {
    location: {
      hostname: opts.pageHostname ?? "publisher.example",
      href: opts.pageHref ?? "https://publisher.example/post-1",
    },
    crypto: {
      getRandomValues: (arr: Uint8Array) => {
        for (let i = 0; i < arr.length; i++) {
          arr[i] = (i * 17 + 5) & 0xff;
        }
        return arr;
      },
    },
    addEventListener: (ev: string, fn: (e: unknown) => void) => {
      const list = windowListeners.get(ev) ?? [];
      list.push(fn);
      windowListeners.set(ev, list);
    },
  };

  const sandboxDocument = {
    currentScript: scriptEl,
    getElementsByTagName: () => [scriptEl],
    querySelector: () => null,
    createElement: (tag: string) => {
      if (tag !== "iframe") throw new Error(`Unexpected tag: ${tag}`);
      const iframeAttrs = new Map<string, string>();
      const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
      const iframe = {
        src: "",
        title: "",
        loading: "",
        style: {} as Record<string, string>,
        attrs: iframeAttrs,
        listeners,
        contentWindow: {
          postMessage: vi.fn(),
        },
        setAttribute: (k: string, v: string) => {
          iframeAttrs.set(k, v);
        },
        getAttribute: (k: string) => iframeAttrs.get(k) ?? null,
        addEventListener: (ev: string, fn: (...args: unknown[]) => void) => {
          const list = listeners.get(ev) ?? [];
          list.push(fn);
          listeners.set(ev, list);
        },
      };
      createdIframes.push(iframe);
      return iframe;
    },
  };

  vm.runInNewContext(code, {
    window: sandboxWindow,
    document: sandboxDocument,
    URL,
    URLSearchParams,
    Uint8Array,
    parseInt,
    isFinite,
    encodeURIComponent,
    Math,
  });

  return {
    iframe: createdIframes[0],
    triggerWindowMessage: (event: unknown) => {
      for (const fn of windowListeners.get("message") ?? []) {
        fn(event);
      }
    },
    triggerIframeLoad: () => {
      for (const fn of createdIframes[0]?.listeners.get("load") ?? []) {
        fn();
      }
    },
  };
}

describe("Track 3 Audit v5 — Embeds & WordPress Security/Reliability", () => {
  describe("H-20: Canonical www origin & WP CP_EMBED_BASE allowlist", () => {
    it("canonicalizes apex https://commentprotocol.com -> https://www.commentprotocol.com in embed.js", () => {
      const { iframe, triggerIframeLoad, triggerWindowMessage } = runEmbedJs({
        scriptSrc: "https://commentprotocol.com/embed.js",
        attrs: {
          "data-base": "https://commentprotocol.com",
          "data-domain": "publisher.example",
        },
      });
      expect(iframe.src).toBe("https://www.commentprotocol.com/embed/publisher.example");

      triggerIframeLoad();
      expect(iframe.contentWindow.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "commentprotocol:init",
          embedId: expect.stringMatching(/^cp_[0-9a-f]{16}$/),
          theme: "light",
        }),
        "https://www.commentprotocol.com",
      );

      const sentInit = iframe.contentWindow.postMessage.mock.calls[0][0] as {
        embedId: string;
      };
      // Resize from www origin must work seamlessly
      triggerWindowMessage({
        origin: "https://www.commentprotocol.com",
        source: iframe.contentWindow,
        data: {
          type: "commentprotocol:resize",
          embedId: sentInit.embedId,
          height: 777,
        },
      });
      expect(iframe.style.height).toBe("777px");
    });

    it("rejects arbitrary external HTTPS data-base in embed.js", () => {
      const { iframe } = runEmbedJs({
        scriptSrc: "https://evil.example/embed.js",
        attrs: {
          "data-base": "https://evil.example",
          "data-domain": "publisher.example",
        },
      });
      expect(iframe.src).toBe("https://www.commentprotocol.com/embed/publisher.example");
    });

    it("hardens WordPress CP_EMBED_BASE & cp_sanitize_base_url to explicit allowlist", () => {
      const php = fs.readFileSync(WP_PHP_PATH, "utf8");
      expect(php).toContain("define('CP_EMBED_BASE', 'https://www.commentprotocol.com');");
      expect(php).toContain("['commentprotocol.com', 'www.commentprotocol.com']");
      expect(php).toContain("isset($parsed['user'])");
      expect(php).toContain("isset($parsed['pass'])");
      expect(php).toContain("isset($parsed['query'])");
      expect(php).toContain("isset($parsed['fragment'])");
    });
  });

  describe("M-15: Cross-domain ?url= phishing, credentials & private host rejection", () => {
    it("strips username/password from valid public URLs", () => {
      expect(parseSafePageUrl("https://alice:secret@example.com/post?a=1")).toBe(
        "https://example.com/post?a=1",
      );
      expect(parseSafePageUrl("https://user@nytimes.com/2026/news")).toBe(
        "https://nytimes.com/2026/news",
      );
    });

    it("rejects loopback, RFC 1918, link-local, IPv6 private, and intranet hosts", () => {
      const blocked = [
        "http://localhost/admin",
        "http://127.0.0.1:8080/secret",
        "http://0x7f000001/secret",
        "http://10.0.0.5/internal",
        "http://172.16.10.2/internal",
        "http://192.168.1.1/router",
        "http://169.254.169.254/latest/meta-data/",
        "http://100.64.0.1/cgnat",
        "http://198.18.0.1/bench",
        "http://[::1]/loopback",
        "http://[fc00::1]/ula",
        "http://[fe80::1]/linklocal",
        "http://[::ffff:127.0.0.1]/mapped",
        "https://printer.local/status",
        "https://wiki.internal/hr",
        "https://jira.corp/issue",
        "https://portal.intranet/login",
        "http://intranet/dashboard",
        "javascript:alert(1)",
        "data:text/html,<script>alert(1)</script>",
      ];
      for (const bad of blocked) {
        expect(parseSafePageUrl(bad), `Expected rejection for ${bad}`).toBeNull();
      }
      expect(isPrivateOrIntranetHost("www.nytimes.com")).toBe(false);
    });

    it("enforces hostMatchesDomain for EmbedDomainShell ?url= filtering", () => {
      expect(
        resolveSafeDomainPageUrl("https://www.nytimes.com/2026/story", "nytimes.com"),
      ).toBe("https://www.nytimes.com/2026/story");
      expect(
        resolveSafeDomainPageUrl("https://cooking.nytimes.com/recipes/1", "nytimes.com"),
      ).toBe("https://cooking.nytimes.com/recipes/1");
      // Cross-domain phishing URLs must be rejected
      expect(
        resolveSafeDomainPageUrl("https://evil.com/phish", "nytimes.com"),
      ).toBeNull();
      expect(
        resolveSafeDomainPageUrl("https://nytimes.com.evil.com/phish", "nytimes.com"),
      ).toBeNull();
      expect(
        resolveSafeDomainPageUrl("https://fake-nytimes.com/phish", "nytimes.com"),
      ).toBeNull();
      // Credentialed same-domain URL has credentials stripped
      expect(
        resolveSafeDomainPageUrl("https://spoof:pass@www.nytimes.com/story", "nytimes.com"),
      ).toBe("https://www.nytimes.com/story");
    });
  });

  describe("M-16: ISR DB-error throw + client page-thread fetch & filtered count", () => {
    it("throws on dbUnavailable in /embed/[hostname]/page.tsx so Vercel ISR serves SWR stale content", async () => {
      vi.resetModules();
      vi.doMock("@/lib/api-helpers", () => ({
        findDomainAndPoolByApex: vi.fn().mockRejectedValue(new Error("Neon DB connection timeout")),
        loadDomainThreadData: vi.fn(),
      }));
      const mod = await import("@/app/embed/[hostname]/page");
      await expect(
        mod.default({ params: Promise.resolve({ hostname: "example.com" }) }),
      ).rejects.toThrow("Neon DB connection timeout");
      vi.doUnmock("@/lib/api-helpers");
    });

    it("filters domain tree, merges client-fetched older page comments, and counts accurately", () => {
      const pageA = "https://example.com/article-a";
      const pageB = "https://example.com/article-b";
      const initialNodes: CommentNode[] = [
        {
          id: "c1",
          body: "On page A",
          createdAt: "2026-12-20T00:00:00.000Z",
          parentId: null,
          authorLabel: "alice",
          authorUsername: "alice",
          authorUserId: "u1",
          score: 5,
          pageUrl: pageA,
          children: [],
        },
        {
          id: "c2",
          body: "On page B",
          createdAt: "2026-12-20T01:00:00.000Z",
          parentId: null,
          authorLabel: "bob",
          authorUsername: "bob",
          authorUserId: "u2",
          score: 3,
          pageUrl: pageB,
          children: [],
        },
      ];

      const filtered = filterTreeByPageUrl(initialNodes, "https://example.com/article-a");
      expect(countCommentTreeNodes(filtered)).toBe(1);

      const merged = mergePageThreadNodes(
        filtered,
        [
          // Duplicate of c1 (must not duplicate)
          {
            id: "c1",
            authorWallet: "Wallet1111111111111",
            authorUsername: "alice",
            body: "On page A",
            score: 5,
            commitmentStatus: "committed",
            createdAt: "2026-12-20T00:00:00.000Z",
            replies: [],
          },
          // Older page-specific comment outside SSR domain slice + reply
          {
            id: "c-older",
            authorWallet: "Wallet2222222222222",
            authorUsername: "charlie",
            body: "Older comment loaded via /api/v1/thread/[targetHash]",
            score: 9,
            commitmentStatus: "committed",
            createdAt: "2026-01-01T00:00:00.000Z",
            replies: [
              {
                id: "c-older-reply",
                authorWallet: "Wallet3333333333333",
                authorUsername: "dana",
                body: "Reply on older comment",
                score: 2,
                commitmentStatus: "committed",
                createdAt: "2026-01-02T00:00:00.000Z",
                replies: [],
              },
            ],
          },
        ],
        pageA,
      );

      expect(merged.map((n) => n.id)).toEqual(["c1", "c-older"]);
      expect(countCommentTreeNodes(merged)).toBe(3);
    });
  });

  describe("M-17: embed.js localhost guard, crypto embedId, clipboard-write removal & strict parentOrigin", () => {
    it("blocks data-base=http://localhost on non-local HTTPS sites, allows on localhost", () => {
      const prodRun = runEmbedJs({
        pageHostname: "publisher.example",
        scriptSrc: "https://www.commentprotocol.com/embed.js",
        attrs: {
          "data-base": "http://localhost:3000",
          "data-domain": "publisher.example",
        },
      });
      expect(prodRun.iframe.src).toBe("https://www.commentprotocol.com/embed/publisher.example");

      const localRun = runEmbedJs({
        pageHostname: "localhost",
        pageHref: "http://localhost:8080/test",
        scriptSrc: "http://localhost:3000/embed.js",
        attrs: {
          "data-base": "http://localhost:3000",
          "data-domain": "publisher.example",
        },
      });
      expect(localRun.iframe.src).toBe("http://localhost:3000/embed/publisher.example");
    });

    it("generates crypto-backed >= 8-char hex embedId and omits allow=clipboard-write", () => {
      const { iframe, triggerIframeLoad } = runEmbedJs({
        attrs: { "data-domain": "publisher.example" },
      });
      expect(iframe.getAttribute("allow")).toBeNull();
      triggerIframeLoad();
      const initPayload = iframe.contentWindow.postMessage.mock.calls[0][0] as {
        embedId: string;
      };
      expect(initPayload.embedId).toMatch(/^cp_[0-9a-f]{16}$/);
    });

    it("rejects unsafe parent origins and never falls back to postMessage('*', ...) for resize", () => {
      expect(parseSafeParentOrigin("https://publisher.example")).toBe("https://publisher.example");
      expect(parseSafeParentOrigin("http://localhost:3000")).toBe("http://localhost:3000");
      expect(parseSafeParentOrigin("http://127.0.0.1:8080")).toBe("http://127.0.0.1:8080");
      expect(parseSafeParentOrigin("http://evil.example")).toBeNull();
      expect(parseSafeParentOrigin("null")).toBeNull();
      expect(parseSafeParentOrigin("file:///etc/passwd")).toBeNull();
      expect(parseSafeParentOrigin("")).toBeNull();

      const reporterSrc = fs.readFileSync(EMBED_HEIGHT_REPORTER_PATH, "utf8");
      expect(reporterSrc).not.toContain('parentOrigin ?? "*"');
      expect(reporterSrc).toContain("if (!activeEmbedId || !parentOrigin) return;");
      expect(reporterSrc).toContain("if (!safeOrigin) return;");
    });
  });

  describe("M-18 & L-7: WordPress double-escape, head/feed dedupe guards & cleanups", () => {
    it("fixes WordPress esc_url double-escaping, wp_head/feed dedupe latches, trailing slashes & empty app_id default", () => {
      const php = fs.readFileSync(WP_PHP_PATH, "utf8");
      // Must NOT wrap esc_url result in esc_attr()
      expect(php).not.toContain("esc_attr($target_esc)");
      expect(php).toContain("$target_esc = esc_url($target_raw, ['http', 'https']);");
      // Head/body/feed dedupe guards
      expect(php).toContain("doing_action('wp_head')");
      expect(php).toContain("did_action('wp_body_open')");
      expect(php).toContain("is_feed()");
      // Trailing slash normalization in $dedupe_key
      expect(php).toContain("rtrim(strtolower($target_raw), '/')");
      // Empty saved comment_protocol_app_id defaults back to CP_DEFAULT_APP_ID (L-7)
      expect(php).toContain("function cp_sanitize_app_id($raw)");
      expect(php).toContain("return $clean !== '' ? $clean : CP_DEFAULT_APP_ID;");
    });

    it("uses rel='noopener noreferrer' consistently in ProtocolEmbedClient and warns in dev when AppAuthContext is null", () => {
      const clientSrc = fs.readFileSync(PROTOCOL_EMBED_CLIENT_PATH, "utf8");
      expect(clientSrc).not.toContain('rel="noreferrer"');
      expect(clientSrc).toContain('rel="noopener noreferrer"');

      const authSrc = fs.readFileSync(APP_AUTH_CONTEXT_PATH, "utf8");
      expect(authSrc).toContain('process.env.NODE_ENV !== "production"');
      expect(authSrc).toContain("console.warn(");
    });
  });
});
