"use client";

import Link from "next/link";
import { useMemo, useState } from "react";
import { cleanDomainInput } from "@/lib/hostname";
import { useCopyFeedback } from "@/lib/clipboard";

type EmbedMode = "domain" | "protocol";
type EmbedTheme = "light" | "dark";
type CodeTab = "script" | "iframe" | "react";

const PROD_ORIGIN = "https://www.commentprotocol.com";

function escapeAttr(val: string): string {
  return val
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function DevelopersEmbedBuilder({
  initialDomain,
  suggestedDomains,
}: {
  initialDomain: string;
  suggestedDomains: string[];
}) {
  const defaultDomain =
    cleanDomainInput(initialDomain) || suggestedDomains[0] || "commentprotocol.com";

  const [mode, setMode] = useState<EmbedMode>("domain");
  const [domain, setDomain] = useState(defaultDomain);
  const [pageScope, setPageScope] = useState<"domain" | "auto" | "custom">("domain");
  const [customPageUrl, setCustomPageUrl] = useState(
    `https://${defaultDomain}/`
  );
  const [appId, setAppId] = useState("commentprotocol");
  const [theme, setTheme] = useState<EmbedTheme>("light");
  const [height, setHeight] = useState(560);
  const [autoResize, setAutoResize] = useState(true);
  const [codeTab, setCodeTab] = useState<CodeTab>("script");
  const { copiedKey, copyText } = useCopyFeedback(1800);

  const normalizedDomain = useMemo(
    () => cleanDomainInput(domain) || "example.com",
    [domain]
  );

  const previewRelativeSrc = useMemo(() => {
    if (mode === "protocol") {
      const qs = new URLSearchParams({
        url: customPageUrl.trim() || `https://${normalizedDomain}/`,
        appId: appId.trim() || "commentprotocol",
        theme,
      });
      return `/embed/protocol?${qs.toString()}`;
    }
    const qs = new URLSearchParams({ theme });
    if (pageScope === "custom" && customPageUrl.trim().startsWith("http")) {
      qs.set("url", customPageUrl.trim());
    }
    return `/embed/${encodeURIComponent(normalizedDomain)}?${qs.toString()}`;
  }, [mode, normalizedDomain, pageScope, customPageUrl, appId, theme]);

  const prodIframeSrc = `${PROD_ORIGIN}${previewRelativeSrc}`;

  const scriptSnippet = useMemo(() => {
    const attrs: string[] = [`src="${PROD_ORIGIN}/embed.js"`];
    if (mode === "protocol") {
      attrs.push(`data-mode="protocol"`);
      if (customPageUrl.trim()) {
        attrs.push(`data-url="${escapeAttr(customPageUrl.trim())}"`);
      }
      if (appId.trim() && appId.trim() !== "commentprotocol") {
        attrs.push(`data-app="${escapeAttr(appId.trim())}"`);
      }
    } else {
      attrs.push(`data-domain="${escapeAttr(normalizedDomain)}"`);
      if (pageScope === "auto") {
        attrs.push(`data-url="auto"`);
      } else if (pageScope === "custom" && customPageUrl.trim()) {
        attrs.push(`data-url="${escapeAttr(customPageUrl.trim())}"`);
      }
    }
    if (theme !== "light") {
      attrs.push(`data-theme="${theme}"`);
    }
    if (height !== 560) {
      attrs.push(`data-height="${height}"`);
    }
    if (!autoResize) {
      attrs.push(`data-auto-resize="false"`);
    }
    return `<script\n  ${attrs.join("\n  ")}\n  async\n></script>`;
  }, [mode, normalizedDomain, pageScope, customPageUrl, appId, theme, height, autoResize]);

  const iframeSnippet = useMemo(() => {
    return `<iframe\n  src="${escapeAttr(prodIframeSrc)}"\n  title="Comment Protocol Discussion"\n  loading="lazy"\n  style="width:100%;min-height:${height}px;border:0;background:transparent;"\n  allow="clipboard-write"\n></iframe>`;
  }, [prodIframeSrc, height]);

  const reactSnippet = useMemo(() => {
    return `export function CommentProtocolWidget() {\n  return (\n    <iframe\n      src="${prodIframeSrc}"\n      title="Comment Protocol Discussion"\n      loading="lazy"\n      allow="clipboard-write"\n      style={{ width: "100%", minHeight: ${height}, border: 0, background: "transparent" }}\n    />\n  );\n}`;
  }, [prodIframeSrc, height]);

  const activeSnippet =
    codeTab === "script"
      ? scriptSnippet
      : codeTab === "iframe"
      ? iframeSnippet
      : reactSnippet;

  const apiExamples = useMemo(
    () => [
      {
        id: "domain-summary",
        method: "GET",
        path: `/api/v1/domain/${normalizedDomain}/summary`,
        title: "Domain Comments + Live USDC Prize Pool",
        desc: "Fetch the domain's comment tree, comment count, and live multi-chain USDC prize pool balance (CORS-enabled).",
        curl: `curl -s "${PROD_ORIGIN}/api/v1/domain/${encodeURIComponent(normalizedDomain)}/summary"`,
      },
      {
        id: "sponsor-info",
        method: "GET",
        path: `/api/sponsors/${normalizedDomain}`,
        title: "Verified Domain Sponsor Profile",
        desc: "Check whether a domain has completed DNS TXT verification and retrieve its official banner, CTA, and pinned note.",
        curl: `curl -s "${PROD_ORIGIN}/api/sponsors/${encodeURIComponent(normalizedDomain)}"`,
      },
      {
        id: "protocol-thread",
        method: "GET",
        path: "/api/v1/thread/{targetHash}?sort=reputation&filter=all",
        title: "Signed Thread + Light-Client Verification Data",
        desc: "Read signed comments by URL hash (`sha256('url:' + canonicalUrl)`). Returns 64-char content-addressed comment IDs, Ed25519 signatures, Merkle proofs, and Arweave TX IDs so your client can verify every post locally.",
        curl: `curl -s "${PROD_ORIGIN}/api/v1/thread/<targetHash>?sort=reputation&filter=all"`,
      },
      {
        id: "merkle-proof",
        method: "GET",
        path: "/api/v1/comment/{commentId}/proof",
        title: "Solana Merkle Proof + Permanent Arweave Link",
        desc: "Verify any comment's RFC-6962 SHA-256 Merkle path against its 10-minute Solana SPL Memo anchor and fetch its permanent Arweave archive URL.",
        curl: `curl -s "${PROD_ORIGIN}/api/v1/comment/<commentId>/proof"`,
      },
      {
        id: "force-include-prepare",
        method: "POST",
        path: "/api/v1/force-include/prepare",
        title: "Censorship Escape Hatch — Prepare Solana Force-Include",
        desc: "Turns any signed comment or vote into a compact (<566B) Solana SPL Memo v2 payload so users can bypass any offline or censoring server directly on Solana L1.",
        curl: `curl -s -X POST "${PROD_ORIGIN}/api/v1/force-include/prepare" -H "Content-Type: application/json" -d '{"kind":"comment","appId":"extension","comment":{...}}'`,
      },
      {
        id: "force-include-ingest",
        method: "POST",
        path: "/api/v1/force-include/ingest",
        title: "Verify & Ingest a Solana L1 Force-Include TX",
        desc: "Pass any confirmed Solana Force-Include transaction signature to verify its Ed25519 signature on-chain and immediately ingest the comment or vote.",
        curl: `curl -s -X POST "${PROD_ORIGIN}/api/v1/force-include/ingest" -H "Content-Type: application/json" -d '{"txSignature":"<solanaTxSig>"}'`,
      },
    ],
    [normalizedDomain]
  );

  return (
    <div className="w-full min-w-0 space-y-5">
      {/* Hero */}
      <section className="card w-full min-w-0 !bg-white">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <span className="inline-flex items-center gap-1 rounded border border-zinc-900 bg-sky-200 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-zinc-900">
              Developers &amp; Embeds
            </span>
            <h1 className="mt-2 text-xl sm:text-2xl font-black tracking-tight text-zinc-900">
              Drop-In Embeddable Comments for Any Website
            </h1>
            <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-zinc-700">
              Add open, spam-resistant comments with live USDC prize pools and
              Solana-anchored Merkle proofs to any blog, docs site, newsletter, or
              web app using one <code>&lt;script&gt;</code> tag or{" "}
              <code>&lt;iframe&gt;</code>. Zero lock-in — your comments stay synced
              across your website, Comment Protocol, and the browser extension.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link
              href={`/sponsors?domain=${encodeURIComponent(normalizedDomain)}`}
              className="inline-flex items-center gap-1.5 rounded border-2 border-zinc-900 bg-amber-300 px-3.5 py-2 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_0_#18181b] hover:bg-amber-200"
            >
              ✓ Claim as Domain Sponsor
            </Link>
            <Link
              href="/publisher"
              className="inline-flex items-center gap-1.5 rounded border-2 border-zinc-900 bg-white px-3.5 py-2 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_0_#18181b] hover:bg-zinc-100"
            >
              📊 Publisher Analytics
            </Link>
          </div>
        </div>
      </section>

      {/* Interactive Embed Builder + Live Preview */}
      <section className="card w-full min-w-0 !bg-white">
        <div className="border-b-2 border-zinc-900 pb-3">
          <h2 className="text-base font-black uppercase tracking-wide text-zinc-900">
            Interactive Embed Builder
          </h2>
          <p className="text-xs text-zinc-600">
            Configure your comment widget below, test it live, and copy the
            drop-in snippet straight into your HTML or React app.
          </p>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Left Controls + Snippets */}
          <div className="min-w-0 space-y-4 lg:col-span-6">
            {/* Mode Switcher */}
            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-zinc-700">
                Widget Mode
              </label>
              <div className="mt-1.5 grid grid-cols-1 gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setMode("domain")}
                  className={`rounded border-2 px-3 py-2 text-left transition cursor-pointer ${
                    mode === "domain"
                      ? "border-zinc-900 bg-amber-200 shadow-[2px_2px_0_0_#18181b]"
                      : "border-zinc-300 bg-white hover:border-zinc-900"
                  }`}
                >
                  <div className="text-xs font-black text-zinc-900">
                    Domain Thread + Prize Pool
                  </div>
                  <div className="mt-0.5 text-[11px] text-zinc-700">
                    Read-only comments, sponsor banner, live USDC pool &amp; full-thread CTA
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setMode("protocol")}
                  className={`rounded border-2 px-3 py-2 text-left transition cursor-pointer ${
                    mode === "protocol"
                      ? "border-zinc-900 bg-amber-200 shadow-[2px_2px_0_0_#18181b]"
                      : "border-zinc-300 bg-white hover:border-zinc-900"
                  }`}
                >
                  <div className="text-xs font-black text-zinc-900">
                    Exact Page URL (Protocol v1)
                  </div>
                  <div className="mt-0.5 text-[11px] text-zinc-700">
                    Signed comments with reputation sort &amp; Solana proof badges
                  </div>
                </button>
              </div>
            </div>

            {mode === "domain" ? (
              <>
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-zinc-700">
                    Website Domain
                  </label>
                  <input
                    type="text"
                    value={domain}
                    onChange={(e) => setDomain(e.target.value)}
                    placeholder="yourdomain.com"
                    className="mt-1 w-full rounded border-2 border-zinc-900 bg-white px-3 py-2 font-mono text-sm text-zinc-900"
                  />
                  {suggestedDomains.length > 0 && (
                    <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] text-zinc-500">Try live:</span>
                      {suggestedDomains.slice(0, 6).map((d) => (
                        <button
                          key={d}
                          type="button"
                          onClick={() => setDomain(d)}
                          className={`rounded border px-2 py-0.5 font-mono text-[11px] cursor-pointer ${
                            normalizedDomain === cleanDomainInput(d)
                              ? "border-zinc-900 bg-zinc-900 text-white font-bold"
                              : "border-zinc-300 bg-zinc-50 text-zinc-700 hover:border-zinc-900"
                          }`}
                        >
                          {d}
                        </button>
                      ))}
                    </div>
                  )}
                </div>

                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-zinc-700">
                    Thread Scope
                  </label>
                  <div className="mt-1 flex flex-wrap gap-2">
                    {(
                      [
                        ["domain", "Whole domain"],
                        ["auto", "Auto per-page URL"],
                        ["custom", "Specific URL"],
                      ] as const
                    ).map(([k, lbl]) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setPageScope(k)}
                        className={`rounded border px-2.5 py-1 text-xs font-bold cursor-pointer ${
                          pageScope === k
                            ? "border-zinc-900 bg-zinc-900 text-white"
                            : "border-zinc-300 bg-white text-zinc-800 hover:border-zinc-900"
                        }`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                  {pageScope === "custom" && (
                    <input
                      type="url"
                      value={customPageUrl}
                      onChange={(e) => setCustomPageUrl(e.target.value)}
                      placeholder={`https://${normalizedDomain}/blog/my-post`}
                      className="mt-2 w-full rounded border-2 border-zinc-900 bg-white px-3 py-1.5 font-mono text-xs text-zinc-900"
                    />
                  )}
                </div>
              </>
            ) : (
              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-zinc-700">
                    Target Page URL
                  </label>
                  <input
                    type="url"
                    value={customPageUrl}
                    onChange={(e) => setCustomPageUrl(e.target.value)}
                    placeholder="https://yoursite.com/article"
                    className="mt-1 w-full rounded border-2 border-zinc-900 bg-white px-3 py-2 font-mono text-xs text-zinc-900"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold uppercase tracking-wider text-zinc-700">
                    Protocol App ID
                  </label>
                  <input
                    type="text"
                    value={appId}
                    onChange={(e) => setAppId(e.target.value)}
                    placeholder="commentprotocol"
                    className="mt-1 w-full rounded border-2 border-zinc-900 bg-white px-3 py-1.5 font-mono text-xs text-zinc-900"
                  />
                </div>
              </div>
            )}

            {/* Theme + Height + Auto-Resize */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-zinc-700">
                  Theme
                </label>
                <div className="mt-1 flex gap-2">
                  {(["light", "dark"] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      onClick={() => setTheme(t)}
                      className={`flex-1 rounded border-2 px-3 py-1.5 text-xs font-bold capitalize cursor-pointer ${
                        theme === t
                          ? "border-zinc-900 bg-zinc-900 text-white"
                          : "border-zinc-300 bg-white text-zinc-800 hover:border-zinc-900"
                      }`}
                    >
                      {t === "light" ? "☀️ Light" : "🌙 Dark"}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-zinc-700">
                  Min Height ({height}px)
                </label>
                <input
                  type="range"
                  min={360}
                  max={820}
                  step={20}
                  value={height}
                  onChange={(e) => setHeight(Number(e.target.value))}
                  className="mt-2.5 w-full accent-zinc-900"
                />
              </div>
            </div>

            <label className="flex items-center gap-2 text-xs font-semibold text-zinc-800 cursor-pointer">
              <input
                type="checkbox"
                checked={autoResize}
                onChange={(e) => setAutoResize(e.target.checked)}
                className="h-4 w-4 accent-zinc-900"
              />
              Auto-resize iframe height as comments load (via{" "}
              <code>postMessage</code> in <code>embed.js</code>)
            </label>

            {/* Code Output */}
            <div className="rounded border-2 border-zinc-900 bg-zinc-950 text-zinc-100 overflow-hidden">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900 px-3 py-2">
                <div className="flex items-center gap-1.5">
                  {(
                    [
                      ["script", "1-Line Script"],
                      ["iframe", "HTML iframe"],
                      ["react", "React / Next.js"],
                    ] as const
                  ).map(([k, lbl]) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => setCodeTab(k)}
                      className={`rounded px-2.5 py-1 text-[11px] font-bold cursor-pointer ${
                        codeTab === k
                          ? "bg-amber-300 text-zinc-950"
                          : "text-zinc-300 hover:bg-zinc-800"
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  onClick={() => copyText("snippet", activeSnippet)}
                  className="rounded border border-zinc-600 bg-zinc-800 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-zinc-700 cursor-pointer"
                >
                  {copiedKey === "snippet" ? "Copied ✓" : "Copy Snippet"}
                </button>
              </div>
              <pre className="overflow-x-auto p-3.5 font-mono text-xs leading-relaxed text-emerald-300">
                <code>{activeSnippet}</code>
              </pre>
            </div>
          </div>

          {/* Right Live Preview */}
          <div className="min-w-0 lg:col-span-6 flex flex-col">
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-xs font-bold uppercase tracking-wider text-zinc-700">
                Live Widget Preview
              </span>
              <a
                href={previewRelativeSrc}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[11px] font-bold text-zinc-700 underline hover:text-zinc-950"
              >
                Open embed URL in new tab ↗
              </a>
            </div>
            <div
              className={`flex-1 overflow-hidden rounded border-2 border-zinc-900 ${
                theme === "dark" ? "bg-zinc-950" : "bg-[#f6f6ef]"
              }`}
            >
              <iframe
                key={previewRelativeSrc}
                src={previewRelativeSrc}
                title="Comment Protocol Live Preview"
                style={{
                  width: "100%",
                  height: `${Math.min(Math.max(height, 420), 680)}px`,
                  border: 0,
                  display: "block",
                }}
              />
            </div>
          </div>
        </div>
      </section>

      {/* Script Attributes Reference */}
      <section className="card w-full min-w-0 !bg-white">
        <h2 className="border-b-2 border-zinc-900 pb-2.5 text-base font-black uppercase tracking-wide text-zinc-900">
          embed.js Configuration Reference
        </h2>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="border-b-2 border-zinc-900 bg-[#f6f6ef] text-[10px] font-bold uppercase tracking-wider text-zinc-700">
                <th className="px-3 py-2">Attribute</th>
                <th className="px-3 py-2">Default</th>
                <th className="px-3 py-2">Description</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-200">
              <tr>
                <td className="px-3 py-2 font-mono font-bold">data-domain</td>
                <td className="px-3 py-2 font-mono text-zinc-600">window.location.hostname</td>
                <td className="px-3 py-2 text-zinc-700">
                  Domain thread to embed (e.g. <code>yoursite.com</code>). Automatically detects the host page&apos;s domain if omitted.
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-mono font-bold">data-mode</td>
                <td className="px-3 py-2 font-mono text-zinc-600">domain</td>
                <td className="px-3 py-2 text-zinc-700">
                  <code>domain</code> (full thread + USDC prize pool + sponsor banner) or <code>protocol</code> (signed Protocol v1 comments by exact URL).
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-mono font-bold">data-url</td>
                <td className="px-3 py-2 font-mono text-zinc-600">(none)</td>
                <td className="px-3 py-2 text-zinc-700">
                  Pass <code>auto</code> to scope comments to the current article URL, or pass an explicit <code>https://...</code> URL.
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-mono font-bold">data-theme</td>
                <td className="px-3 py-2 font-mono text-zinc-600">light</td>
                <td className="px-3 py-2 text-zinc-700">
                  <code>light</code> or <code>dark</code> widget styling.
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-mono font-bold">data-height</td>
                <td className="px-3 py-2 font-mono text-zinc-600">560</td>
                <td className="px-3 py-2 text-zinc-700">
                  Initial minimum iframe height in pixels (<code>260</code>–<code>3000</code>).
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-mono font-bold">data-auto-resize</td>
                <td className="px-3 py-2 font-mono text-zinc-600">true</td>
                <td className="px-3 py-2 text-zinc-700">
                  Listens for origin-verified <code>commentprotocol:resize</code> messages to automatically grow/shrink the iframe.
                </td>
              </tr>
              <tr>
                <td className="px-3 py-2 font-mono font-bold">data-target</td>
                <td className="px-3 py-2 font-mono text-zinc-600">(inline)</td>
                <td className="px-3 py-2 text-zinc-700">
                  Optional CSS selector (e.g. <code>#comments</code>) to mount the iframe into instead of next to the script tag.
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      {/* Public REST API & On-Chain Proofs */}
      <section className="card w-full min-w-0 !bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-zinc-900 pb-3">
          <div>
            <h2 className="text-base font-black uppercase tracking-wide text-zinc-900">
              Open REST API &amp; Solana Merkle Proofs
            </h2>
            <p className="text-xs text-zinc-600">
              Build custom UIs, bots, or verifiers against live CORS-enabled JSON endpoints.
            </p>
          </div>
          <span className="rounded border border-emerald-700/40 bg-emerald-50 px-2.5 py-1 text-[11px] font-bold text-emerald-900">
            Arweave DA + Solana Memo Anchoring · Every 10 min
          </span>
        </div>

        <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
          {apiExamples.map((ep) => (
            <div
              key={ep.id}
              className="flex flex-col justify-between rounded border-2 border-zinc-900 bg-[#f6f6ef] p-3.5"
            >
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-300">
                    {ep.method}
                  </span>
                  <span className="text-xs font-black text-zinc-900">
                    {ep.title}
                  </span>
                </div>
                <div className="mt-1 font-mono text-[11px] text-zinc-700 break-all">
                  {ep.path}
                </div>
                <p className="mt-1.5 text-xs text-zinc-700">{ep.desc}</p>
              </div>
              <div className="mt-3 flex items-center justify-between gap-2 rounded bg-zinc-950 px-2.5 py-2 font-mono text-[11px] text-emerald-300">
                <code className="truncate">{ep.curl}</code>
                <button
                  type="button"
                  onClick={() => copyText(ep.id, ep.curl)}
                  className="shrink-0 rounded border border-zinc-700 bg-zinc-800 px-2 py-0.5 font-sans text-[10px] font-bold text-white hover:bg-zinc-700 cursor-pointer"
                >
                  {copiedKey === ep.id ? "Copied ✓" : "Copy"}
                </button>
              </div>
            </div>
          ))}
        </div>
      </section>

      {/* Decentralized Infrastructure: Permanent Arweave DA, Community Indexer & Light Client */}
      <section className="card w-full min-w-0 !bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-zinc-900 pb-3">
          <div>
            <h2 className="text-base font-black uppercase tracking-wide text-zinc-900">
              Decentralized Verification &amp; 1-Command Community Indexer
            </h2>
            <p className="text-xs text-zinc-600">
              Zero lock-in in plain English: run your own indexer with no Postgres and no dependency on commentprotocol.com.
            </p>
          </div>
          <Link
            href="/whitepaper"
            className="rounded border-2 border-zinc-900 bg-amber-200 px-3 py-1 text-[11px] font-bold text-zinc-900 hover:bg-amber-100"
          >
            Read Plain-English Whitepaper ↗
          </Link>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-4 md:grid-cols-3">
          <div className="rounded border-2 border-zinc-900 bg-[#f6f6ef] p-3.5">
            <div className="text-xs font-black uppercase tracking-wide text-zinc-900">
              1. Permanent Arweave + Solana DA
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-zinc-700">
              Every 10 minutes, full signed comments and vote bundles are archived permanently on{" "}
              <strong>Arweave</strong> (alongside IPFS) and stamped onto{" "}
              <strong>Solana SPL Memo v2</strong>. New comment IDs are the SHA-256 fingerprint of
              the signed post itself — nobody can quietly swap or alter history.
            </p>
          </div>

          <div className="rounded border-2 border-zinc-900 bg-[#f6f6ef] p-3.5">
            <div className="text-xs font-black uppercase tracking-wide text-zinc-900">
              2. Browser Light Client (v0.7.1)
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-zinc-700">
              Our browser extension checks Ed25519 signatures, active-page target hashes, and
              RFC-6962 Merkle proofs right on the user&apos;s device (showing{" "}
              <strong>✓ Verified Locally</strong>). Users can point <strong>⚙ Settings</strong> at
              any custom Community Indexer without ever leaking their login token.
            </p>
          </div>

          <div className="rounded border-2 border-zinc-900 bg-[#f6f6ef] p-3.5">
            <div className="text-xs font-black uppercase tracking-wide text-zinc-900">
              3. Solana Escape Hatch &amp; ZK Tally
            </div>
            <p className="mt-1.5 text-xs leading-relaxed text-zinc-700">
              If any server omits a signed post or vote, users can stamp a ~200-byte{" "}
              <strong>Force-Include</strong> memo directly onto Solana L1. Daily 1% USDC prize pool
              winners are audited via permanent tally receipts and our open-source{" "}
              <strong>RISC Zero</strong> Rust prover (<code>contracts/zk-tally</code>).
            </p>
          </div>
        </div>

        <div className="mt-4 rounded border-2 border-zinc-900 bg-zinc-950 text-zinc-100 overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900 px-3 py-2">
            <span className="text-[11px] font-bold text-amber-300">
              Run Your Own Community Indexer (Zero Dependencies · Node 20+ or Docker)
            </span>
            <button
              type="button"
              onClick={() =>
                copyText(
                  "indexer-cmd",
                  "git clone https://github.com/COMMENTZRUS/comment-protocol.git\ncd comment-protocol/indexer\nnpm test && npm start\n# Or with Docker:\ndocker compose up -d"
                )
              }
              className="rounded border border-zinc-600 bg-zinc-800 px-2.5 py-0.5 text-[10px] font-bold text-white hover:bg-zinc-700 cursor-pointer"
            >
              {copiedKey === "indexer-cmd" ? "Copied ✓" : "Copy Commands"}
            </button>
          </div>
          <pre className="overflow-x-auto p-3.5 font-mono text-xs leading-relaxed text-emerald-300">
            <code>{`git clone https://github.com/COMMENTZRUS/comment-protocol.git
cd comment-protocol/indexer
npm test && npm start        # Zero-Postgres HTTP API on http://localhost:8787
# Or run via Docker:
docker compose up -d`}</code>
          </pre>
        </div>
      </section>
    </div>
  );
}
