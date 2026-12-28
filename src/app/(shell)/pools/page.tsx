import type { Metadata } from "next";
import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import {
  PoolsExplorerClient,
  type InitialActivePool,
} from "@/components/pools-explorer-client";
import { prisma } from "@/lib/prisma";
import { apexHostCandidates, cleanHostParam } from "@/lib/hostname";
import { normalizePageUrl } from "@/lib/page-url";
import { isValidTopicType, normalizeTopicKey } from "@/lib/prize-pools/config";
import { normalizeTargetId, targetHash } from "@/lib/protocol/target";

export const metadata: Metadata = {
  title: "Prize Pools — Comment Protocol",
  description:
    "Fund any webpage, domain, or discussion topic in USDC (Solana or Ethereum) — 1% distributes daily to the Top 30 commenters.",
};

export const revalidate = 30;

type PoolsSearchParams = {
  scope?: string;
  url?: string;
  domain?: string;
  topicType?: string;
  topicKey?: string;
  label?: string;
  donate?: string;
};

export default async function PoolsPage({
  searchParams,
}: {
  searchParams: Promise<PoolsSearchParams>;
}) {
  const sp = await searchParams;
  let initialPool: InitialActivePool | null = null;
  const wantDonate = sp.donate === "1";

  const scope = sp.scope?.trim().toLowerCase();
  if (scope === "page" && sp.url) {
    const validUrl = normalizePageUrl(sp.url);
    if (validUrl) {
      const canonicalUrl = normalizeTargetId("url", validUrl);
      const topicKey = targetHash("url", canonicalUrl);
      let domainHost: string | undefined;
      try {
        domainHost = cleanHostParam(new URL(canonicalUrl).hostname) ?? undefined;
      } catch {
        domainHost = undefined;
      }
      initialPool = {
        topicType: "topic",
        topicKey,
        label: canonicalUrl,
        scope: "page",
        pageUrl: canonicalUrl,
        domainHost,
        defaultOpenDonate: wantDonate,
      };
    }
  } else if (scope === "domain" && sp.domain) {
    const apex = cleanHostParam(sp.domain);
    if (apex) {
      let existingDomain: { hostname: string } | null = null;
      try {
        existingDomain = await prisma.domain.findFirst({
          where: { hostname: { in: apexHostCandidates(apex) } },
          select: { hostname: true },
          orderBy: { createdAt: "asc" },
        });
      } catch (e) {
        console.error("[PoolsPage] Failed to lookup domain:", e);
      }
      const canonicalHost = existingDomain?.hostname ?? apex;
      const validPageUrl = sp.url ? normalizePageUrl(sp.url) : null;
      const canonicalPageUrl = validPageUrl ? normalizeTargetId("url", validPageUrl) : undefined;
      initialPool = {
        topicType: "domain",
        topicKey: canonicalHost,
        label: canonicalHost,
        scope: "domain",
        pageUrl: canonicalPageUrl,
        domainHost: canonicalHost,
        defaultOpenDonate: wantDonate,
      };
    }
  } else if (sp.topicType && sp.topicKey) {
    const rawType = sp.topicType.trim().toLowerCase();
    const rawKey = sp.topicKey.trim();
    if (isValidTopicType(rawType) && rawKey && rawKey.length <= 256) {
      const normalizedKey = normalizeTopicKey(rawType, rawKey);
      let resolvedLabel = sp.label?.trim() || normalizedKey;
      if (!sp.label?.trim()) {
        try {
          const existing = await prisma.prizePool.findUnique({
            where: {
              topicType_topicKey: {
                topicType: rawType,
                topicKey: normalizedKey,
              },
            },
            select: { label: true },
          });
          if (existing?.label) resolvedLabel = existing.label;
        } catch (e) {
          console.error("[PoolsPage] Failed to lookup prize pool label:", e);
        }
      }
      const isPageUrlLabel = Boolean(normalizePageUrl(resolvedLabel));
      let domainHost: string | undefined;
      if (isPageUrlLabel) {
        try {
          domainHost = cleanHostParam(new URL(resolvedLabel).hostname) ?? undefined;
        } catch {
          domainHost = undefined;
        }
      } else if (rawType === "domain") {
        domainHost = normalizedKey;
      }
      initialPool = {
        topicType: rawType,
        topicKey: normalizedKey,
        label: resolvedLabel,
        scope: isPageUrlLabel ? "page" : rawType === "domain" ? "domain" : undefined,
        pageUrl: isPageUrlLabel ? resolvedLabel : undefined,
        domainHost,
        defaultOpenDonate: wantDonate,
      };
    }
  }

  const explorerKey = initialPool
    ? `${initialPool.scope ?? initialPool.topicType}:${initialPool.topicKey}:${initialPool.defaultOpenDonate ? "1" : "0"}`
    : "default";

  return (
    <AppShell wide>
      <SiteHeader />
      <NavPills active="pools" />
      <PoolsExplorerClient key={explorerKey} initialPool={initialPool} />
    </AppShell>
  );
}
