"use client";

import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { computeTargetHashAsync, normalizeUrlTarget } from "@commentzrus/protocol-sdk/browser";
import { EmbedHeightReporter } from "@/components/embed-height-reporter";
import {
  CommenterBadgesInline,
  type CommentAuthorBadgeFields,
} from "@/components/commenter-badges-inline";
import {
  ProtocolEmbedClient,
  parseSafePageUrl,
  type ProtocolCommentNode,
} from "@/components/protocol-embed/ProtocolEmbedClient";
import type { CommentNode } from "@/lib/comments";
import type { ThreadContext } from "@/lib/comment-navigation";
import { threadReplyUrl } from "@/lib/comment-navigation";
import { hostMatchesDomain } from "@/lib/hostname";
import { formatShortRelative } from "@/lib/relative-time";

export { parseSafePageUrl };

const SITE_ORIGIN = "https://www.commentprotocol.com";
const emptySubscribe = () => () => {};

/**
 * Validates an optional `?url=` query param against `apex` so cross-domain URLs,
 * credentialed URLs, and private/intranet hosts are rejected (M-15).
 */
export function resolveSafeDomainPageUrl(
  raw: string | null | undefined,
  apex: string,
): string | null {
  const safeUrl = parseSafePageUrl(raw);
  if (!safeUrl || !apex) return null;
  try {
    const parsed = new URL(safeUrl);
    if (!hostMatchesDomain(parsed.hostname, apex)) return null;
    return safeUrl;
  } catch {
    return null;
  }
}

export function countCommentTreeNodes(nodes: CommentNode[]): number {
  let total = 0;
  for (const node of nodes) {
    total += 1;
    if (node.children.length > 0) {
      total += countCommentTreeNodes(node.children);
    }
  }
  return total;
}

export function protocolCommentNodeToCommentNode(
  node: ProtocolCommentNode,
  pageUrl: string,
  parentId: string | null = null,
): CommentNode {
  const wallet = node.authorWallet || "";
  const fallback =
    wallet.length > 10
      ? `${wallet.slice(0, 4)}…${wallet.slice(-4)}`
      : wallet || "anon";
  return {
    id: node.id,
    body: node.body,
    createdAt: node.createdAt,
    parentId,
    authorLabel: node.authorUsername?.trim() || fallback,
    authorUsername: node.authorUsername ?? null,
    authorUserId: "",
    score: node.score,
    pageUrl,
    source: "protocol",
    humanityTier: node.authorHumanityTier ?? 0,
    authorBadges: node.authorBadges as CommentNode["authorBadges"],
    authorStreakDays: node.authorStreakDays,
    authorHumanityVerified: node.authorHumanityVerified,
    authorGitcoinVerified: node.authorGitcoinVerified,
    authorOg69Verified: node.authorOg69Verified,
    authorReputationUsdc: node.authorReputationUsdc,
    commitmentStatus: node.commitmentStatus,
    verifiedOnChain: node.verifiedOnChain,
    onChainBatchId: node.onChainBatchId ?? null,
    children: Array.isArray(node.replies)
      ? node.replies.map((child) =>
          protocolCommentNodeToCommentNode(child, pageUrl, node.id),
        )
      : [],
  };
}

function collectNodeIds(nodes: CommentNode[], out: Set<string>): void {
  for (const n of nodes) {
    out.add(n.id);
    if (n.children.length > 0) collectNodeIds(n.children, out);
  }
}

function pruneAlreadyPresent(
  nodes: CommentNode[],
  seenIds: Set<string>,
): CommentNode[] {
  const out: CommentNode[] = [];
  for (const node of nodes) {
    if (seenIds.has(node.id)) {
      // Promote unseen replies only if their parent wasn't already merged;
      // existing nodes from the initial slice keep their own children.
      continue;
    }
    seenIds.add(node.id);
    out.push({
      ...node,
      children: pruneAlreadyPresent(node.children, seenIds),
    });
  }
  return out;
}

/**
 * Merges client-fetched `/api/v1/thread/[targetHash]` page comments with the
 * SSR domain slice without duplicating IDs (M-16).
 */
export function mergePageThreadNodes(
  initialNodes: CommentNode[],
  remoteProtocolNodes: ProtocolCommentNode[],
  pageUrl: string,
): CommentNode[] {
  if (remoteProtocolNodes.length === 0) return initialNodes;
  const seenIds = new Set<string>();
  collectNodeIds(initialNodes, seenIds);
  const converted = remoteProtocolNodes.map((n) =>
    protocolCommentNodeToCommentNode(n, pageUrl, null),
  );
  const additions = pruneAlreadyPresent(converted, seenIds);
  if (additions.length === 0) return initialNodes;
  return [...initialNodes, ...additions];
}

export function filterTreeByPageUrl(
  nodes: CommentNode[],
  normalizedTarget: string,
): CommentNode[] {
  const out: CommentNode[] = [];
  for (const node of nodes) {
    const nodeNorm = node.pageUrl ? normalizeUrlTarget(node.pageUrl) : null;
    if (nodeNorm && nodeNorm === normalizedTarget) {
      out.push(node);
      continue;
    }
    if (node.children.length > 0) {
      const filteredChildren = filterTreeByPageUrl(node.children, normalizedTarget);
      if (filteredChildren.length > 0) {
        out.push({ ...node, children: filteredChildren });
      }
    }
  }
  return out;
}

function EmbedAuthorLink({
  node,
  isDark,
}: {
  node: CommentNode;
  isDark: boolean;
}) {
  const un = node.authorUsername?.trim();
  const display = un ? `@${un}` : node.authorLabel;
  const cls = isDark
    ? "font-bold text-zinc-100 hover:underline"
    : "font-bold text-zinc-900 hover:underline";

  if (un) {
    return (
      <a
        href={`${SITE_ORIGIN}/user/${encodeURIComponent(un)}`}
        target="_blank"
        rel="noopener noreferrer"
        className={cls}
      >
        {display}
      </a>
    );
  }

  return (
    <span className={isDark ? "font-bold text-zinc-100" : "font-bold text-zinc-900"}>
      {display}
    </span>
  );
}

function EmbedReadonlyBranch({
  node,
  context,
  isDark,
  mounted,
}: {
  node: CommentNode;
  context: ThreadContext;
  isDark: boolean;
  mounted: boolean;
}) {
  const rel = mounted ? formatShortRelative(node.createdAt) : "";
  const externalReplyHref = `${SITE_ORIGIN}${threadReplyUrl(context, node.id)}`;
  const parentHref = node.parentId != null ? `#c-${node.parentId}` : null;
  const clickablePageUrl = parseSafePageUrl(node.pageUrl);
  const badgeNode = node as CommentNode & CommentAuthorBadgeFields;

  return (
    <li
      id={`c-${node.id}`}
      className={`min-w-0 max-w-full overflow-hidden rounded border px-2.5 py-2 text-xs sm:px-3 ${
        isDark
          ? "border-zinc-700 bg-zinc-900 text-zinc-100"
          : "border-zinc-300 bg-[#f6f6ef] text-zinc-900"
      }`}
    >
      <div
        className={`mb-1 flex items-start justify-between gap-2 text-[11px] sm:gap-3 ${
          isDark ? "text-zinc-400" : "text-zinc-600"
        }`}
      >
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <EmbedAuthorLink node={node} isDark={isDark} />
            <CommenterBadgesInline
              username={node.authorUsername}
              badges={badgeNode.authorBadges}
              streakDays={badgeNode.authorStreakDays}
              og69Verified={badgeNode.authorOg69Verified}
              humanityVerified={badgeNode.authorHumanityVerified}
              gitcoinVerified={badgeNode.authorGitcoinVerified}
              variant={isDark ? "dark" : "light"}
              embedMode
            />
            <span
              suppressHydrationWarning
              className={isDark ? "text-zinc-400" : "text-zinc-500"}
            >
              {rel}
            </span>
          </div>
          {clickablePageUrl ? (
            <a
              href={clickablePageUrl}
              target="_blank"
              rel="noopener noreferrer"
              title={clickablePageUrl}
              className={`mt-0.5 block max-w-full truncate font-mono text-[10px] underline ${
                isDark
                  ? "text-zinc-400 decoration-zinc-600 hover:text-sky-300 hover:decoration-sky-300"
                  : "text-zinc-600 decoration-zinc-400/70 hover:text-blue-700 hover:decoration-blue-700"
              }`}
            >
              {clickablePageUrl}
            </a>
          ) : null}
        </div>
        <span
          className={`shrink-0 font-mono font-bold ${
            isDark ? "text-amber-300" : "text-amber-800"
          }`}
        >
          ▲ {node.score}
        </span>
      </div>

      <p
        className={`whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm ${
          isDark ? "text-zinc-100" : "text-zinc-900"
        }`}
      >
        {node.body}
      </p>

      <div
        className={`mt-1.5 flex flex-wrap gap-x-3 text-[11px] ${
          isDark ? "text-zinc-400" : "text-zinc-600"
        }`}
      >
        {parentHref ? (
          <a
            href={parentHref}
            className={
              isDark
                ? "underline hover:text-zinc-100"
                : "underline hover:text-zinc-900"
            }
          >
            parent
          </a>
        ) : null}
        <a
          href={externalReplyHref}
          target="_blank"
          rel="noopener noreferrer"
          className={
            isDark
              ? "underline hover:text-zinc-100"
              : "underline hover:text-zinc-900"
          }
        >
          reply / tip ↗
        </a>
      </div>

      {node.children.length > 0 ? (
        <ul
          className={`mt-2.5 ml-1 min-w-0 space-y-2 border-l-2 pl-2 sm:ml-2 sm:pl-3 ${
            isDark ? "border-zinc-700" : "border-zinc-300"
          }`}
        >
          {node.children.map((child) => (
            <EmbedReadonlyBranch
              key={child.id}
              node={child}
              context={context}
              isDark={isDark}
              mounted={mounted}
            />
          ))}
        </ul>
      ) : null}
    </li>
  );
}

/**
 * Ultra-lightweight, zero-Privy read-only thread renderer for `/embed/*` iframes.
 * Links interactive actions (comment, upvote, reply, tip) out to commentprotocol.com.
 */
export function EmbedReadonlyThread({
  nodes,
  context,
  embedTheme = "light",
  emptyHint,
}: {
  nodes: CommentNode[];
  context: ThreadContext;
  embedTheme?: "light" | "dark";
  emptyHint?: string;
}) {
  const mounted = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
  const isDark = embedTheme === "dark";

  const hint =
    emptyHint ??
    "No comments yet. Open Comment Protocol to leave the first note for this domain.";

  if (nodes.length === 0) {
    return (
      <p className={`text-[12px] ${isDark ? "text-zinc-400" : "text-[#828282]"}`}>
        {hint}
      </p>
    );
  }

  return (
    <ul className="w-full min-w-0 space-y-3">
      {nodes.map((node) => (
        <EmbedReadonlyBranch
          key={node.id}
          node={node}
          context={context}
          isDark={isDark}
          mounted={mounted}
        />
      ))}
    </ul>
  );
}

type EmbedDomainShellProps =
  | { status: "invalid" }
  | { status: "db_unavailable"; apex: string }
  | { status: "not_found"; apex: string }
  | {
      status: "ready";
      apex: string;
      hostname: string;
      totalComments: number;
      poolFormatted: string;
      dailyFormatted: string | null;
      threadDegraded: boolean;
      nodes: CommentNode[];
      poolStrip?: ReactNode;
      sponsorBanner?: ReactNode;
    };

/**
 * Client presentation shell for `/embed/[hostname]`.
 * Reads optional `?theme=dark` and `?url=...` query params (plus `commentprotocol:init`
 * theme from `embed.js`) strictly on the client so the Server Component never reads
 * `searchParams` and stays 100% ISR/edge-cached (`revalidate = 30`).
 */
export function EmbedDomainShell(props: EmbedDomainShellProps) {
  const locationSearch = useSyncExternalStore(
    emptySubscribe,
    () => window.location.search,
    () => "",
  );
  const [postMessageTheme, setPostMessageTheme] = useState<"light" | "dark" | null>(
    null,
  );
  const [remotePageThread, setRemotePageThread] = useState<{
    pageUrl: string;
    comments: ProtocolCommentNode[];
  } | null>(null);

  const propsApex = props.status !== "invalid" ? props.apex : "";
  const { queryDark, pageUrl, pageAppId } = useMemo(() => {
    if (!locationSearch) {
      return {
        queryDark: false,
        pageUrl: null as string | null,
        pageAppId: "extension",
      };
    }
    const sp = new URLSearchParams(locationSearch);
    return {
      queryDark: sp.get("theme") === "dark",
      pageUrl: propsApex ? resolveSafeDomainPageUrl(sp.get("url"), propsApex) : null,
      pageAppId: sp.get("appId")?.trim() || "extension",
    };
  }, [locationSearch, propsApex]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const data = event.data as { type?: unknown; theme?: unknown } | null;
      if (!data || typeof data !== "object") return;
      if (data.type === "commentprotocol:init") {
        if (data.theme === "dark") setPostMessageTheme("dark");
        else if (data.theme === "light") setPostMessageTheme("light");
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  // M-16: When `?url=` is active, fetch `/api/v1/thread/[targetHash]` client-side using
  // the canonical URL target hash so older page-specific comments outside the SSR domain
  // slice load accurately while keeping `/embed/[hostname]` 100% ISR-cached.
  useEffect(() => {
    if (props.status !== "ready" || !pageUrl) return;
    let cancelled = false;
    const activeUrl = pageUrl;
    void (async () => {
      try {
        const hash = await computeTargetHashAsync("url", activeUrl);
        if (cancelled) return;
        const params = new URLSearchParams({
          appId: pageAppId,
          sort: "reputation",
          filter: "all",
        });
        const res = await fetch(`/api/v1/thread/${hash}?${params.toString()}`);
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { comments?: ProtocolCommentNode[] };
        if (!cancelled && Array.isArray(data.comments)) {
          setRemotePageThread({ pageUrl: activeUrl, comments: data.comments });
        }
      } catch {
        // Keep filtered SSR slice if client fetch fails transiently
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [props.status, pageUrl, pageAppId]);

  const dark = postMessageTheme !== null ? postMessageTheme === "dark" : queryDark;

  const readyNodes = props.status === "ready" ? props.nodes : null;
  const visibleNodes = useMemo(() => {
    if (!readyNodes) return [];
    if (!pageUrl) return readyNodes;
    const filteredInitial = filterTreeByPageUrl(
      readyNodes,
      normalizeUrlTarget(pageUrl),
    );
    if (remotePageThread && remotePageThread.pageUrl === pageUrl) {
      return mergePageThreadNodes(
        filteredInitial,
        remotePageThread.comments,
        pageUrl,
      );
    }
    return filteredInitial;
  }, [readyNodes, pageUrl, remotePageThread]);

  const displayedCommentCount =
    props.status === "ready"
      ? pageUrl
        ? countCommentTreeNodes(visibleNodes)
        : props.totalComments
      : 0;

  if (props.status === "invalid") {
    return (
      <div
        className={`min-h-full px-2 py-3 ${
          dark ? "bg-zinc-950 text-zinc-100" : "bg-transparent text-zinc-900"
        }`}
      >
        <EmbedHeightReporter />
        <div className="mx-auto max-w-2xl">
          <div
            className={`overflow-hidden rounded border-2 ${
              dark
                ? "border-zinc-700 bg-zinc-900 text-zinc-100"
                : "border-zinc-900 bg-white text-zinc-900 shadow-[4px_4px_0_0_rgba(0,0,0,0.12)]"
            }`}
          >
            <div className="space-y-2 px-4 py-5 text-center">
              <div className="font-mono text-sm font-black">Invalid domain</div>
              <p className={`text-xs ${dark ? "text-zinc-400" : "text-zinc-600"}`}>
                Pass a valid hostname (for example, <code>example.com</code>) to
                embed a Comment Protocol thread.
              </p>
              <div className="pt-1">
                <a
                  href={`${SITE_ORIGIN}/developers`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded border-2 border-zinc-900 bg-amber-300 px-3 py-1.5 text-xs font-bold text-zinc-900 hover:bg-amber-200"
                >
                  Embed Documentation ↗
                </a>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const fullThreadHref = `${SITE_ORIGIN}/thread/${encodeURIComponent(props.apex)}${
    pageUrl ? `?url=${encodeURIComponent(pageUrl)}` : ""
  }`;

  if (props.status === "db_unavailable") {
    return (
      <div
        className={`min-h-full px-2 py-3 ${
          dark ? "bg-zinc-950 text-zinc-100" : "bg-transparent text-zinc-900"
        }`}
      >
        <EmbedHeightReporter />
        <div className="mx-auto max-w-2xl">
          <div
            className={`overflow-hidden rounded border-2 ${
              dark
                ? "border-zinc-700 bg-zinc-900 text-zinc-100"
                : "border-zinc-900 bg-white text-zinc-900 shadow-[4px_4px_0_0_rgba(0,0,0,0.12)]"
            }`}
          >
            <div className="space-y-2.5 px-4 py-5 text-center">
              <div className="font-mono text-sm font-black">{props.apex}</div>
              <p className={`text-xs ${dark ? "text-zinc-400" : "text-zinc-600"}`}>
                Comments are temporarily unavailable due to a brief service
                hiccup. Please try again shortly or open the full thread.
              </p>
              <div className="pt-1">
                <a
                  href={fullThreadHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded border-2 border-zinc-900 bg-amber-300 px-3 py-1.5 text-xs font-bold text-zinc-900 hover:bg-amber-200"
                >
                  Open on Comment Protocol ↗
                </a>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  if (props.status === "not_found") {
    const createHref = `${SITE_ORIGIN}/?domain=${encodeURIComponent(props.apex)}`;
    return (
      <div
        className={`min-h-full px-2 py-3 ${
          dark ? "bg-zinc-950 text-zinc-100" : "bg-transparent text-zinc-900"
        }`}
      >
        <EmbedHeightReporter />
        <div className="mx-auto max-w-2xl">
          <div
            className={`overflow-hidden rounded border-2 ${
              dark
                ? "border-zinc-700 bg-zinc-900 text-zinc-100"
                : "border-zinc-900 bg-white text-zinc-900 shadow-[4px_4px_0_0_rgba(0,0,0,0.12)]"
            }`}
          >
            <div className="space-y-2.5 px-4 py-5 text-center">
              <div className="font-mono text-sm font-black">{props.apex}</div>
              <p className={`text-xs ${dark ? "text-zinc-400" : "text-zinc-600"}`}>
                No Comment Protocol thread has been opened for{" "}
                <strong>{props.apex}</strong> yet. Start the discussion or claim
                this domain to sponsor its USDC prize pool.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <a
                  href={createHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="rounded border-2 border-zinc-900 bg-amber-300 px-3 py-1.5 text-xs font-bold text-zinc-900 hover:bg-amber-200"
                >
                  Open Thread on Comment Protocol ↗
                </a>
                <a
                  href={`${SITE_ORIGIN}/sponsors?domain=${encodeURIComponent(props.apex)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`rounded border px-3 py-1.5 text-xs font-semibold ${
                    dark
                      ? "border-zinc-600 text-zinc-200 hover:bg-zinc-800"
                      : "border-zinc-400 text-zinc-800 hover:bg-zinc-100"
                  }`}
                >
                  Claim as Domain Sponsor
                </a>
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const embedTheme: "dark" | "light" = dark ? "dark" : "light";

  return (
    <div
      className={`min-h-full px-2 py-2.5 ${
        dark ? "bg-zinc-950 text-zinc-100" : "bg-transparent text-zinc-900"
      }`}
    >
      <EmbedHeightReporter />
      <div className="mx-auto max-w-2xl">
        <div
          className={`overflow-hidden rounded border-2 ${
            dark
              ? "border-zinc-700 bg-zinc-900 text-zinc-100"
              : "border-zinc-900 bg-white text-zinc-900 shadow-[4px_4px_0_0_rgba(0,0,0,0.12)]"
          }`}
        >
          {/* Compact header bar with live USDC pool */}
          <div
            className={`flex flex-wrap items-center justify-between gap-2 border-b-2 px-3.5 py-2.5 ${
              dark
                ? "border-zinc-700 bg-zinc-950 text-zinc-100"
                : "border-zinc-900 bg-zinc-900 text-white"
            }`}
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="truncate font-mono text-xs font-black sm:text-sm">
                {props.hostname}
              </span>
              <span className="rounded bg-white/15 px-1.5 py-0.5 text-[10px] font-bold">
                {displayedCommentCount}{" "}
                {displayedCommentCount === 1 ? "comment" : "comments"}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded border border-emerald-400/50 bg-emerald-950/90 px-2 py-0.5 text-[11px] font-bold text-emerald-300">
                Pool: {props.poolFormatted} USDC
                {props.dailyFormatted ? ` (${props.dailyFormatted}/day)` : ""}
              </span>
              <a
                href={fullThreadHref}
                target="_blank"
                rel="noopener noreferrer"
                className="text-[11px] font-bold text-amber-300 underline hover:text-amber-200"
              >
                Full Thread ↗
              </a>
            </div>
          </div>

          {!dark && props.poolStrip ? props.poolStrip : null}

          {props.sponsorBanner ?? null}

          <div
            className={`border-b-2 px-3.5 py-3.5 ${
              dark
                ? "border-zinc-700 bg-zinc-900 text-zinc-100"
                : "border-zinc-900 bg-[#f6f6ef]"
            }`}
          >
            <div className="mb-2.5 flex items-center justify-between gap-2">
              <h2
                className={`text-[11px] font-bold uppercase tracking-wider ${
                  dark ? "text-zinc-400" : "text-zinc-600"
                }`}
              >
                Discussion
              </h2>
              {pageUrl ? (
                <span
                  className={`max-w-[240px] truncate font-mono text-[10px] ${
                    dark ? "text-zinc-400" : "text-zinc-500"
                  }`}
                  title={pageUrl}
                >
                  Page: {pageUrl}
                </span>
              ) : null}
            </div>
            {props.threadDegraded ? (
              <p
                className={`mb-2.5 rounded border px-2.5 py-2 text-xs ${
                  dark
                    ? "border-amber-500/40 bg-amber-950/60 text-amber-200"
                    : "border-amber-300 bg-amber-50 text-amber-900"
                }`}
              >
                Comments are temporarily unavailable. Please try again in a
                moment or open the full thread.
              </p>
            ) : null}
            <EmbedReadonlyThread
              nodes={visibleNodes}
              context={{
                mode: "domain",
                hostname: props.hostname,
                ...(pageUrl ? { pageUrl } : {}),
              }}
              embedTheme={embedTheme}
            />
          </div>

          <div
            className={`flex flex-wrap items-center justify-between gap-2 px-3.5 py-3 ${
              dark ? "bg-zinc-950/70 text-zinc-200" : "bg-white text-zinc-800"
            }`}
          >
            <p className="text-xs">
              Read-only embed preview — post, upvote, or tip USDC directly on
              Comment Protocol.
            </p>
            <a
              href={fullThreadHref}
              target="_blank"
              rel="noopener noreferrer"
              className="shrink-0 rounded border-2 border-zinc-900 bg-amber-300 px-3 py-1.5 text-xs font-bold text-zinc-900 hover:bg-amber-200"
            >
              Join / Comment / Tip ↗
            </a>
          </div>

          <div
            className={`flex flex-wrap items-center justify-between gap-2 border-t px-3.5 py-2 text-[11px] ${
              dark
                ? "border-zinc-800 bg-zinc-950 text-zinc-400"
                : "border-zinc-200 bg-zinc-50 text-zinc-600"
            }`}
          >
            <a
              href={SITE_ORIGIN}
              target="_blank"
              rel="noopener noreferrer"
              className="font-semibold hover:underline"
            >
              Powered by Comment Protocol
            </a>
            <div className="flex items-center gap-3">
              <a
                href={`${SITE_ORIGIN}/sponsors?domain=${encodeURIComponent(props.apex)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="hover:underline"
              >
                Sponsor Pool
              </a>
              <a
                href={`${SITE_ORIGIN}/developers?domain=${encodeURIComponent(props.hostname)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="hover:underline"
              >
                Embed
              </a>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Zero-Privy client shell for `/embed/protocol`.
 * Resolves query parameters and computes `targetHash` in the browser via Web Crypto
 * so `/embed/protocol/page.tsx` stays 100% statically cached on the CDN without SSR.
 */
export function EmbedProtocolShell() {
  const mounted = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
  const locationSearch = useSyncExternalStore(
    emptySubscribe,
    () => window.location.search,
    () => "",
  );
  const [postMessageTheme, setPostMessageTheme] = useState<"light" | "dark" | null>(
    null,
  );
  const [hashState, setHashState] = useState<{
    targetUrl: string;
    hash: string | null;
    failed: boolean;
  } | null>(null);

  const parsed = useMemo(() => {
    const sp = new URLSearchParams(locationSearch);
    const appId = sp.get("appId")?.trim() || "commentprotocol";
    const rawTargetUrl =
      sp.get("targetUrl")?.trim() || sp.get("url")?.trim() || "";
    const queryTheme: "light" | "dark" =
      sp.get("theme") === "dark" ? "dark" : "light";
    const embedId = sp.get("embedId")?.trim() || "";
    const targetUrl = parseSafePageUrl(rawTargetUrl);
    return { appId, rawTargetUrl, queryTheme, embedId, targetUrl };
  }, [locationSearch]);

  const theme: "light" | "dark" = postMessageTheme ?? parsed.queryTheme;

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const data = event.data as { type?: unknown; theme?: unknown } | null;
      if (!data || typeof data !== "object") return;
      if (data.type === "commentprotocol:init") {
        if (data.theme === "dark") setPostMessageTheme("dark");
        else if (data.theme === "light") setPostMessageTheme("light");
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    if (!mounted || !parsed.targetUrl) return;
    let cancelled = false;
    const urlForHash = parsed.targetUrl;
    void computeTargetHashAsync("url", urlForHash)
      .then((hash) => {
        if (!cancelled) {
          setHashState({ targetUrl: urlForHash, hash, failed: false });
        }
      })
      .catch(() => {
        if (!cancelled) {
          setHashState({ targetUrl: urlForHash, hash: null, failed: true });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [mounted, parsed.targetUrl]);

  if (!mounted) {
    return (
      <div
        style={{
          padding: 16,
          fontFamily: "Verdana, sans-serif",
          fontSize: 12,
          background: "#f6f6ef",
          color: "#666",
        }}
      >
        <EmbedHeightReporter />
        Loading discussion…
      </div>
    );
  }

  const resolvedHash =
    parsed.targetUrl && hashState?.targetUrl === parsed.targetUrl
      ? hashState
      : null;

  if (!parsed.targetUrl || resolvedHash?.failed) {
    return (
      <div
        style={{
          padding: 16,
          fontFamily: "Verdana, sans-serif",
          fontSize: 12,
          background: theme === "dark" ? "#09090b" : "#f6f6ef",
          color: theme === "dark" ? "#f4f4f5" : "#222",
        }}
      >
        <EmbedHeightReporter embedId={parsed.embedId} />
        {parsed.rawTargetUrl ? (
          "Invalid target URL. Expected a valid http:// or https:// URL."
        ) : (
          <>
            Missing <code>url</code> (or <code>targetUrl</code>) query parameter.
          </>
        )}
      </div>
    );
  }

  if (resolvedHash?.hash) {
    return (
      <ProtocolEmbedClient
        appId={parsed.appId}
        targetHash={resolvedHash.hash}
        targetUrl={parsed.targetUrl}
        theme={theme}
        embedId={parsed.embedId}
      />
    );
  }

  return (
    <div
      style={{
        padding: 16,
        fontFamily: "Verdana, sans-serif",
        fontSize: 12,
        background: theme === "dark" ? "#09090b" : "#f6f6ef",
        color: theme === "dark" ? "#a1a1aa" : "#666",
      }}
    >
      <EmbedHeightReporter embedId={parsed.embedId} />
      Loading discussion…
    </div>
  );
}
