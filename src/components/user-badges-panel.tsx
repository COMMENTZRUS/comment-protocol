"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePrivy } from "@privy-io/react-auth";
import { useAppAuth } from "@/components/app-auth-context";
import type {
  BadgeActionType,
  BadgeCategory,
  BadgeRarity,
  UserBadgeItem,
  UserBadgesResponse,
} from "@/components/commenter-badges-inline";

const HUMANITY_STATUS_UPDATED_EVENT = "cp:humanity-status-updated";
const GITCOIN_PASSPORT_APP_URL = "https://app.passport.xyz";

type FilterKey = "all" | "earned" | BadgeCategory;

const CATEGORY_TABS: Array<{ key: FilterKey; label: string }> = [
  { key: "all", label: "All" },
  { key: "earned", label: "Earned" },
  { key: "identity", label: "Identity & Proof of Humanity" },
  { key: "comments", label: "Commenting & Streaks" },
  { key: "reputation", label: "Reputation & Influence" },
  { key: "economy", label: "Crypto & Economy" },
  { key: "community", label: "Community & Governance" },
];

const RARITY_STYLES: Record<
  BadgeRarity,
  { border: string; bg: string; tagBg: string; tagColor: string; label: string }
> = {
  common: {
    border: "#c8d6d6",
    bg: "#f9fbfb",
    tagBg: "#e8efef",
    tagColor: "#465555",
    label: "Common",
  },
  uncommon: {
    border: "#8ad1b3",
    bg: "#f2fbf7",
    tagBg: "#daf4e8",
    tagColor: "#0e6b45",
    label: "Uncommon",
  },
  rare: {
    border: "#8bb3ff",
    bg: "#f3f7ff",
    tagBg: "#dde9ff",
    tagColor: "#0a3fa8",
    label: "Rare",
  },
  epic: {
    border: "#bfa0ff",
    bg: "#f8f4ff",
    tagBg: "#ece0ff",
    tagColor: "#5a24b5",
    label: "Epic",
  },
  legendary: {
    border: "#f0b949",
    bg: "#fffaf0",
    tagBg: "#fef0c7",
    tagColor: "#8f5500",
    label: "Legendary",
  },
};

function getRarityStyle(rarity: string) {
  return (
    RARITY_STYLES[rarity as BadgeRarity] ?? RARITY_STYLES.common
  );
}

function normalizeActionType(
  action?: UserBadgeItem["action"]
): BadgeActionType | null {
  if (!action) return null;
  if (typeof action === "string") return action;
  return action.type ?? null;
}

function formatProgressValue(val: number, unit: string): string {
  if (unit === "USDC" || unit === "usdc") {
    return `$${val.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
  }
  return val.toLocaleString();
}

function isSafeHttpsUrl(raw?: string | null): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Safely bridges `usePrivy().linkTwitter` ONLY when mounted inside `<PrivyProvider>`
 * (guaranteed when `privyClientConfigured && authenticated`).
 */
function PrivyTwitterLinkerBridge({
  onBind,
}: {
  onBind: (fn: (() => void) | null) => void;
}) {
  const { linkTwitter } = usePrivy();
  useEffect(() => {
    onBind(() => linkTwitter);
    return () => onBind(null);
  }, [linkTwitter, onBind]);
  return null;
}

export type UserBadgesPanelProps = {
  isOwner?: boolean;
  username?: string | null;
  initialData?: UserBadgesResponse | null;
  onBadgesLoaded?: (data: UserBadgesResponse) => void;
  onNavigateSection?: (
    sectionId: "usdc-wallets" | "connected-wallets" | "account-bio-section"
  ) => void;
};

export function UserBadgesPanel({
  isOwner = false,
  username,
  initialData = null,
  onBadgesLoaded,
  onNavigateSection,
}: UserBadgesPanelProps) {
  const {
    ready,
    authenticated,
    privyClientConfigured,
    user: privyUser,
    connectedWallets,
    linkWallet,
    getAccessToken,
  } = useAppAuth();

  const [payload, setPayload] = useState<UserBadgesResponse | null>(initialData);
  const [loading, setLoading] = useState<boolean>(!initialData);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<FilterKey>(isOwner ? "all" : "earned");
  const [expandedPublic, setExpandedPublic] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [startingHumanity, setStartingHumanity] = useState(false);
  const [verifyingGitcoin, setVerifyingGitcoin] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionLink, setActionLink] = useState<{
    href: string;
    label: string;
  } | null>(null);

  const linkTwitterRef = useRef<(() => void) | null>(null);
  const onBadgesLoadedRef = useRef(onBadgesLoaded);

  useEffect(() => {
    onBadgesLoadedRef.current = onBadgesLoaded;
  }, [onBadgesLoaded]);

  const bindLinkTwitter = useCallback((fn: (() => void) | null) => {
    linkTwitterRef.current = fn;
  }, []);

  // Sync if parent updates initialData
  useEffect(() => {
    if (initialData) {
      setPayload(initialData);
      setLoading(false);
    }
  }, [initialData]);

  // Reset stuck redirect button state if user navigates back via browser bfcache
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onPageShow = () => setStartingHumanity(false);
    window.addEventListener("pageshow", onPageShow);
    return () => window.removeEventListener("pageshow", onPageShow);
  }, []);

  const loadBadges = useCallback(
    async (signal?: AbortSignal, silent = false) => {
      if (isOwner) {
        if (!ready || !authenticated) {
          if (!initialData) {
            setPayload(null);
            setLoading(false);
          }
          return;
        }
      } else if (!username?.trim()) {
        setLoading(false);
        return;
      }

      if (!silent) setLoading(true);
      else setRefreshing(true);
      setError(null);

      try {
        let res: Response;
        if (isOwner) {
          const token = await getAccessToken();
          if (!token || signal?.aborted) {
            if (!signal?.aborted) {
              setLoading(false);
              setRefreshing(false);
            }
            return;
          }
          res = await fetch("/api/v1/users/me/badges", {
            method: "GET",
            headers: { Authorization: `Bearer ${token}` },
            cache: "no-store",
            signal,
          });
        } else {
          res = await fetch(
            `/api/v1/users/${encodeURIComponent(username!.trim())}/badges`,
            {
              method: "GET",
              cache: "no-store",
              signal,
            }
          );
        }

        if (!res.ok) {
          // If backend route isn't deployed yet and we have initialData, keep initialData quietly
          if (initialData && res.status === 404) {
            return;
          }
          throw new Error(`Unable to load badges (${res.status})`);
        }

        const data = (await res.json()) as UserBadgesResponse;
        if (!signal?.aborted && data && Array.isArray(data.badges)) {
          setPayload(data);
          onBadgesLoadedRef.current?.(data);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        if (!signal?.aborted && !initialData) {
          setError(err instanceof Error ? err.message : "Failed to load badges.");
        }
      } finally {
        if (!signal?.aborted) {
          setLoading(false);
          setRefreshing(false);
        }
      }
    },
    [isOwner, ready, authenticated, username, getAccessToken, initialData]
  );

  // Re-fetch when linked accounts change in owner mode (e.g. after linking X or wallet)
  const linkedAccountSig = useMemo(() => {
    if (!isOwner) return "";
    const accounts = privyUser?.linkedAccounts ?? [];
    return (
      accounts
        .map((a) => {
          const rec = a as { type?: string; address?: string; username?: string };
          return `${rec.type || ""}:${rec.address || rec.username || ""}`;
        })
        .join("|") + `#w:${connectedWallets.length}`
    );
  }, [isOwner, privyUser, connectedWallets.length]);

  useEffect(() => {
    const controller = new AbortController();
    void loadBadges(controller.signal, Boolean(initialData));
    return () => controller.abort();
  }, [loadBadges, linkedAccountSig, initialData]);

  // Listen for Proof of Humanity updates from HumanityVerifyWidget
  useEffect(() => {
    if (!isOwner || typeof window === "undefined") return;
    const onHumanityUpdate = () => {
      void loadBadges(undefined, true);
    };
    window.addEventListener(HUMANITY_STATUS_UPDATED_EVENT, onHumanityUpdate);
    return () =>
      window.removeEventListener(
        HUMANITY_STATUS_UPDATED_EVENT,
        onHumanityUpdate
      );
  }, [isOwner, loadBadges]);

  // Merge live client-side Privy linked accounts on owner mode for instant unlock feedback
  const effectivePayload = useMemo<UserBadgesResponse | null>(() => {
    if (!payload) return null;
    if (!isOwner) return payload;

    const linked = (privyUser?.linkedAccounts ?? []) as Array<{
      type?: string;
      username?: string;
    }>;
    const clientTwitterAcc = linked.find(
      (a) => (a.type || "").toLowerCase() === "twitter_oauth"
    );
    const clientTwitterConnected = Boolean(
      clientTwitterAcc || privyUser?.twitter?.username
    );
    const clientTwitterUsername =
      (clientTwitterAcc?.username || privyUser?.twitter?.username || "")
        .trim()
        .replace(/^@+/, "") || null;

    const hasSol = connectedWallets.some((w) => w.chainType === "solana");
    const hasEth = connectedWallets.some((w) => w.chainType === "ethereum");
    const clientWalletConnected = hasSol || hasEth;
    const clientMultiChain = hasSol && hasEth;

    const twitterConnected = Boolean(
      payload.twitterConnected || clientTwitterConnected
    );
    const twitterUsername = payload.twitterUsername || clientTwitterUsername;
    const walletConnected = Boolean(
      payload.walletConnected || clientWalletConnected
    );

    const badges = payload.badges.map((b) => {
      if (
        (b.id === "x_connected" || b.id === "twitter_connected") &&
        twitterConnected &&
        !b.unlocked
      ) {
        return { ...b, unlocked: true, action: undefined };
      }
      if (b.id === "wallet_connected" && walletConnected && !b.unlocked) {
        return { ...b, unlocked: true, action: undefined };
      }
      if (b.id === "multichain" && clientMultiChain && !b.unlocked) {
        return {
          ...b,
          unlocked: true,
          action: undefined,
          progress: { current: 2, target: 2, unit: "chains" },
        };
      }
      return b;
    });

    const unlockedCount = badges.reduce(
      (sum, b) => sum + (b.unlocked ? 1 : 0),
      0
    );

    return {
      ...payload,
      twitterConnected,
      twitterUsername,
      walletConnected,
      unlockedCount,
      badges,
    };
  }, [payload, isOwner, privyUser, connectedWallets]);

  const handleBadgeAction = (rawAction?: UserBadgeItem["action"]) => {
    const action = normalizeActionType(rawAction);
    if (!action || !isOwner) return;
    setActionNotice(null);
    setActionLink(null);

    if (action === "x" || action === "connect_x") {
      try {
        if (linkTwitterRef.current) {
          linkTwitterRef.current();
        } else {
          setActionNotice(
            "X linking requires an active Privy session. Please refresh or sign in again."
          );
        }
      } catch {
        setActionNotice(
          "X account linking is opening via Privy. If it did not open, ensure X OAuth is enabled."
        );
      }
      return;
    }

    if (action === "wallet" || action === "connect_wallet") {
      linkWallet({ walletChainType: "ethereum-and-solana" });
      return;
    }

    if (action === "humanity" || action === "verify_humanity") {
      if (startingHumanity || effectivePayload?.humanityConfigured === false) {
        return;
      }
      void (async () => {
        setStartingHumanity(true);
        setActionNotice("Opening Humanity Protocol hand scan verification…");
        try {
          const token = await getAccessToken();
          if (!token) {
            setActionNotice(
              "Sign in again to start Humanity Protocol verification."
            );
            setStartingHumanity(false);
            return;
          }
          const res = await fetch("/api/v1/humanity/start", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ returnTo: "/profile#user-badges" }),
          });
          const data = (await res.json().catch(() => null)) as {
            authorizeUrl?: string;
            error?: string;
          } | null;
          if (!res.ok || !isSafeHttpsUrl(data?.authorizeUrl)) {
            setActionNotice(
              data?.error ||
                "Unable to start Humanity Protocol verification right now."
            );
            setStartingHumanity(false);
            return;
          }
          window.location.assign(data.authorizeUrl);
        } catch (err) {
          setActionNotice(
            err instanceof Error
              ? err.message
              : "Unable to start Humanity Protocol verification."
          );
          setStartingHumanity(false);
        }
      })();
      return;
    }

    if (action === "gitcoin" || action === "verify_gitcoin") {
      if (verifyingGitcoin || effectivePayload?.gitcoinConfigured === false) {
        return;
      }
      void (async () => {
        setVerifyingGitcoin(true);
        setActionNotice("Checking your Gitcoin / Human Passport score…");
        try {
          const token = await getAccessToken();
          if (!token) {
            setActionNotice(
              "Sign in again to verify your Gitcoin Passport."
            );
            return;
          }
          const res = await fetch("/api/v1/humanity/gitcoin/verify", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({}),
          });
          const data = (await res.json().catch(() => null)) as {
            ok?: boolean;
            score?: number;
            threshold?: number;
            error?: string;
            code?: string;
            humanVerification?: unknown;
          } | null;

          if (!res.ok) {
            if (data?.code === "GITCOIN_NO_ETH_WALLET") {
              linkWallet({ walletChainType: "ethereum-only" });
            }
            if (
              data?.code === "GITCOIN_SCORE_TOO_LOW" ||
              data?.code === "GITCOIN_CREDENTIAL_EXPIRED"
            ) {
              setActionLink({
                href: GITCOIN_PASSPORT_APP_URL,
                label: "Open app.passport.xyz →",
              });
            }
            setActionNotice(
              data?.error || "Unable to verify Gitcoin Passport right now."
            );
            return;
          }

          const scoreLabel =
            typeof data?.score === "number"
              ? ` (score ${data.score.toFixed(1)} / ${data.threshold ?? 20})`
              : "";
          setActionNotice(
            `✓ Gitcoin Passport verified${scoreLabel}! Unlocked your 🪪 Gitcoin Passport badge and Prize Pool eligibility.`
          );
          if (data?.humanVerification && typeof window !== "undefined") {
            window.dispatchEvent(
              new CustomEvent(HUMANITY_STATUS_UPDATED_EVENT, {
                detail: data.humanVerification,
              })
            );
          }
          await loadBadges(undefined, true);
        } catch (err) {
          setActionNotice(
            err instanceof Error
              ? err.message
              : "Unable to verify Gitcoin Passport right now."
          );
        } finally {
          setVerifyingGitcoin(false);
        }
      })();
      return;
    }

    if (action === "fund" || action === "fund_usdc") {
      if (onNavigateSection) {
        onNavigateSection("usdc-wallets");
        return;
      }
      document
        .getElementById("usdc-wallets")
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }

    if (action === "verify_og69") {
      if (onNavigateSection) {
        onNavigateSection("connected-wallets");
        return;
      }
      document
        .getElementById("connected-wallets")
        ?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }

    if (action === "bio" || action === "edit_bio") {
      if (onNavigateSection) {
        onNavigateSection("account-bio-section");
        return;
      }
      const el = document.getElementById("account-bio-section");
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
        const textarea = el.querySelector("textarea");
        if (textarea instanceof HTMLTextAreaElement) {
          textarea.focus();
        }
      }
    }
  };

  const actionButtonLabel = (
    rawAction?: UserBadgeItem["action"]
  ): string | null => {
    const action = normalizeActionType(rawAction);
    if (!action) return null;
    if (action === "humanity" || action === "verify_humanity") {
      if (startingHumanity) return "Opening Humanity…";
      if (effectivePayload?.humanityConfigured === false) {
        return "Humanity Setup Pending";
      }
      return "Verify Hand Scan →";
    }
    if (action === "gitcoin" || action === "verify_gitcoin") {
      if (verifyingGitcoin) return "Checking Passport…";
      if (effectivePayload?.gitcoinConfigured === false) {
        return "Gitcoin Setup Pending";
      }
      return "Verify Gitcoin →";
    }
    if (typeof rawAction === "object" && rawAction?.label) {
      return rawAction.label;
    }
    switch (action) {
      case "x":
      case "connect_x":
        return "Connect X →";
      case "wallet":
      case "connect_wallet":
        return "Link Wallet →";
      case "fund":
      case "fund_usdc":
        return "Fund USDC →";
      case "verify_og69":
        return "Verify OG69 →";
      case "bio":
      case "edit_bio":
        return "Edit Bio →";
      default:
        return null;
    }
  };

  if (loading && !effectivePayload) {
    return (
      <section
        id="user-badges"
        className="card border-2 border-zinc-900 bg-white p-4 text-xs text-zinc-500"
      >
        Loading commenter badges…
      </section>
    );
  }

  if (error && !effectivePayload) {
    return (
      <section
        id="user-badges"
        className="card space-y-2 border-2 border-zinc-900 bg-white p-4 text-xs"
      >
        <p className="font-semibold text-red-700">{error}</p>
        <button
          type="button"
          onClick={() => void loadBadges(undefined, false)}
          className="cursor-pointer rounded border border-zinc-400 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-800 hover:bg-zinc-100"
        >
          Retry
        </button>
      </section>
    );
  }

  if (!effectivePayload) {
    return null;
  }

  const earnedBadges = effectivePayload.badges.filter((b) => b.unlocked);
  const completionPct =
    effectivePayload.totalCount > 0
      ? Math.round(
          (effectivePayload.unlockedCount / effectivePayload.totalCount) * 100
        )
      : 0;

  const filteredBadges = effectivePayload.badges.filter((b) => {
    if (filter === "all") return true;
    if (filter === "earned") return b.unlocked;
    return b.category === filter;
  });

  const displayedBadges = [...filteredBadges].sort((a, b) => {
    if (a.unlocked !== b.unlocked) return a.unlocked ? -1 : 1;
    return 0;
  });

  const displayName =
    effectivePayload.username || username || "This commenter";

  return (
    <section
      id="user-badges"
      className="card border-2 border-zinc-900 bg-white p-4 text-xs text-zinc-900"
    >
      {isOwner && privyClientConfigured && authenticated ? (
        <PrivyTwitterLinkerBridge onBind={bindLinkTwitter} />
      ) : null}

      {/* Header Row */}
      <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-black text-zinc-900">
              🏅 Commenter Badges ({effectivePayload.unlockedCount} /{" "}
              {effectivePayload.totalCount})
            </h3>
            {effectivePayload.streakDays >= 2 ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-orange-300 bg-orange-50 px-2 py-0.5 text-[11px] font-bold text-orange-800">
                🔥 {effectivePayload.streakDays}-day streak
              </span>
            ) : null}
            {effectivePayload.og69Verified ? (
              <span className="inline-flex items-center gap-1 rounded-full border border-amber-400 bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-900">
                👑 OG69
              </span>
            ) : null}
            {effectivePayload.twitterConnected &&
            effectivePayload.twitterUsername ? (
              <a
                href={`https://x.com/${encodeURIComponent(effectivePayload.twitterUsername)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1 rounded-full border border-blue-200 bg-blue-50 px-2 py-0.5 text-[11px] font-bold text-blue-700 hover:underline"
              >
                🐦 @{effectivePayload.twitterUsername}
              </a>
            ) : null}
          </div>
          <p className="mt-1 text-[11px] text-zinc-600">
            {isOwner
              ? `Unlock ${effectivePayload.totalCount} collectible emoji badges by verifying Proof of Humanity, linking accounts, commenting daily, and building USDC reputation.`
              : `${displayName} has unlocked ${effectivePayload.unlockedCount} of ${effectivePayload.totalCount} Comment Protocol badges (${completionPct}%).`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {isOwner && !effectivePayload.twitterConnected ? (
            <button
              type="button"
              onClick={() => handleBadgeAction("x")}
              className="cursor-pointer rounded border border-zinc-900 bg-zinc-900 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-zinc-800"
            >
              🐦 Connect X
            </button>
          ) : null}

          {isOwner && !effectivePayload.humanityVerified ? (
            <button
              type="button"
              disabled={
                startingHumanity ||
                effectivePayload.humanityConfigured === false
              }
              onClick={() => handleBadgeAction("humanity")}
              className="cursor-pointer rounded bg-emerald-700 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-800 disabled:cursor-not-allowed disabled:bg-zinc-400"
            >
              {startingHumanity
                ? "Opening Humanity…"
                : "🖐️ Verify Hand Scan"}
            </button>
          ) : null}

          {isOwner && !effectivePayload.gitcoinVerified ? (
            <button
              type="button"
              disabled={
                verifyingGitcoin ||
                effectivePayload.gitcoinConfigured === false
              }
              onClick={() => handleBadgeAction("gitcoin")}
              className="cursor-pointer rounded bg-blue-700 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-blue-800 disabled:cursor-not-allowed disabled:bg-zinc-400"
            >
              {verifyingGitcoin
                ? "Checking Passport…"
                : "🪪 Verify Gitcoin"}
            </button>
          ) : null}

          {isOwner ? (
            <button
              type="button"
              disabled={refreshing}
              onClick={() => void loadBadges(undefined, true)}
              className="cursor-pointer rounded border border-zinc-300 bg-zinc-50 px-2.5 py-1 text-[11px] font-semibold text-zinc-800 hover:bg-zinc-100 disabled:cursor-wait"
            >
              {refreshing ? "Refreshing…" : "↻ Refresh"}
            </button>
          ) : effectivePayload.badges.length > 0 ? (
            <button
              type="button"
              onClick={() => {
                setExpandedPublic((prev) => {
                  const next = !prev;
                  setFilter(next ? "all" : "earned");
                  return next;
                });
              }}
              className="cursor-pointer rounded border border-zinc-300 bg-zinc-50 px-2.5 py-1 text-[11px] font-semibold text-zinc-800 hover:bg-zinc-100"
            >
              {expandedPublic
                ? "Show Earned Only"
                : `Browse All ${effectivePayload.totalCount} Badges`}
            </button>
          ) : null}
        </div>
      </div>

      {/* Overall Completion Progress Bar */}
      <div className="mb-3 h-1.5 overflow-hidden rounded-full bg-zinc-200">
        <div
          className="h-full bg-emerald-700 transition-all duration-300"
          style={{
            width: `${Math.max(
              completionPct,
              effectivePayload.unlockedCount > 0 ? 3 : 0
            )}%`,
          }}
        />
      </div>

      {/* Earned Emoji Showcase Strip */}
      {earnedBadges.length > 0 ? (
        <div className="mb-3 flex flex-wrap gap-1.5 rounded border border-zinc-200 bg-zinc-50 p-2.5">
          {earnedBadges.map((b) => {
            const rs = getRarityStyle(b.rarity);
            return (
              <span
                key={`earned-pill-${b.id}`}
                title={`${b.name} (${rs.label}): ${b.description}`}
                style={{
                  borderColor: rs.border,
                  backgroundColor: rs.bg,
                }}
                className="inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-[11px] font-bold text-zinc-900"
              >
                <span className="text-[13px] leading-none">{b.emoji}</span>
                <span>{b.name}</span>
              </span>
            );
          })}
        </div>
      ) : (
        <div className="mb-3 rounded border border-dashed border-zinc-300 bg-zinc-50 px-3 py-2 text-[11px] text-zinc-600">
          {isOwner
            ? "No badges unlocked yet — verify Proof of Humanity, connect X or a wallet, or post your first comment to earn your first badge!"
            : "No badges unlocked yet."}
        </div>
      )}

      {actionNotice ? (
        <div className="mb-3 rounded border border-blue-200 bg-blue-50 px-3 py-2 text-[11px] text-blue-950">
          {actionNotice}
          {actionLink ? (
            <>
              {" "}
              <a
                href={actionLink.href}
                target="_blank"
                rel="noopener noreferrer"
                className="font-bold text-blue-700 underline"
              >
                {actionLink.label}
              </a>
            </>
          ) : null}
        </div>
      ) : null}

      {/* Full Interactive Categorized Grid */}
      {(isOwner || expandedPublic) && effectivePayload.badges.length > 0 ? (
        <>
          <div className="mb-3 flex flex-wrap gap-1.5">
            {CATEGORY_TABS.map((tab) => {
              const active = filter === tab.key;
              const label =
                tab.key === "all"
                  ? `All (${effectivePayload.totalCount})`
                  : tab.key === "earned"
                    ? `Earned (${effectivePayload.unlockedCount})`
                    : tab.label;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => setFilter(tab.key)}
                  className={`cursor-pointer rounded border px-2.5 py-1 text-[11px] transition-colors ${
                    active
                      ? "border-blue-700 bg-blue-700 font-bold text-white"
                      : "border-zinc-300 bg-zinc-50 font-medium text-zinc-800 hover:bg-zinc-100"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>

          {displayedBadges.length === 0 ? (
            <p className="py-2 text-[11px] text-zinc-500">
              No badges in this category yet.
            </p>
          ) : (
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {displayedBadges.map((b) => {
                const rs = getRarityStyle(b.rarity);
                const pct =
                  b.progress && b.progress.target > 0
                    ? Math.min(
                        100,
                        Math.round(
                          (b.progress.current / b.progress.target) * 100
                        )
                      )
                    : b.unlocked
                      ? 100
                      : 0;
                const actionType = normalizeActionType(b.action);
                const ctaLabel =
                  isOwner && !b.unlocked ? actionButtonLabel(b.action) : null;
                const ctaWaiting =
                  ((actionType === "humanity" ||
                    actionType === "verify_humanity") &&
                    startingHumanity) ||
                  ((actionType === "gitcoin" ||
                    actionType === "verify_gitcoin") &&
                    verifyingGitcoin);
                const ctaUnconfigured =
                  ((actionType === "humanity" ||
                    actionType === "verify_humanity") &&
                    effectivePayload.humanityConfigured === false) ||
                  ((actionType === "gitcoin" ||
                    actionType === "verify_gitcoin") &&
                    effectivePayload.gitcoinConfigured === false);
                const ctaDisabled = ctaWaiting || ctaUnconfigured;

                return (
                  <div
                    key={b.id}
                    style={{
                      borderColor: b.unlocked ? rs.border : "#e2e7e7",
                      backgroundColor: b.unlocked ? rs.bg : "#fafafa",
                    }}
                    className={`flex flex-col justify-between gap-2 rounded-md border p-2.5 ${
                      b.unlocked ? "opacity-100" : "opacity-80"
                    }`}
                  >
                    <div>
                      <div className="flex items-center justify-between gap-2">
                        <span
                          aria-hidden="true"
                          className="text-xl leading-none"
                          style={{
                            filter: b.unlocked ? "none" : "grayscale(75%)",
                          }}
                        >
                          {b.emoji}
                        </span>
                        <span
                          style={{
                            backgroundColor: b.unlocked
                              ? "#daf4e8"
                              : rs.tagBg,
                            color: b.unlocked ? "#0e6b45" : rs.tagColor,
                          }}
                          className="whitespace-nowrap rounded-full px-2 py-0.5 text-[10px] font-bold"
                        >
                          {b.unlocked ? `✓ ${rs.label}` : rs.label}
                        </span>
                      </div>

                      <div
                        className={`mt-1.5 text-xs font-bold ${
                          b.unlocked ? "text-zinc-900" : "text-zinc-700"
                        }`}
                      >
                        {b.name}
                      </div>
                      <p className="mt-0.5 text-[11px] leading-snug text-zinc-600">
                        {b.description}
                      </p>
                      {!b.unlocked && b.howToEarn ? (
                        <p className="mt-1 text-[10px] text-zinc-500">
                          How to earn: {b.howToEarn}
                        </p>
                      ) : null}
                    </div>

                    <div>
                      {b.progress && !b.unlocked ? (
                        <div>
                          <div className="mb-1 flex justify-between text-[10px] text-zinc-600">
                            <span>
                              {formatProgressValue(
                                b.progress.current,
                                b.progress.unit
                              )}{" "}
                              /{" "}
                              {formatProgressValue(
                                b.progress.target,
                                b.progress.unit
                              )}{" "}
                              {b.progress.unit.toUpperCase() !== "USDC"
                                ? b.progress.unit
                                : ""}
                            </span>
                            <span>{pct}%</span>
                          </div>
                          <div className="h-1 overflow-hidden rounded-full bg-zinc-200">
                            <div
                              className="h-full bg-blue-700"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      ) : null}

                      {ctaLabel ? (
                        <button
                          type="button"
                          disabled={ctaDisabled}
                          onClick={() => handleBadgeAction(b.action)}
                          className={`mt-2 w-full rounded px-2 py-1 text-[11px] font-bold text-white transition-colors ${
                            ctaUnconfigured
                              ? "cursor-not-allowed bg-zinc-400"
                              : ctaWaiting
                                ? "cursor-wait bg-blue-600 opacity-80"
                                : "cursor-pointer bg-blue-700 hover:bg-blue-800"
                          }`}
                        >
                          {ctaLabel}
                        </button>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
