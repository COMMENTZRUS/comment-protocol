"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AppShell } from "@/components/app-shell";
import { SiteHeader } from "@/components/site-header";
import { NavPills } from "@/components/nav-pills";
import { useAppAuth } from "@/components/app-auth-context";
import { UsdcWalletsPanel } from "@/components/usdc-wallets-panel";
import { ConnectedWalletsPanel } from "@/components/connected-wallets-panel";
import {
  HumanityVerifyWidget,
  type HumanityStatusPayload,
} from "@/components/humanity-verify-widget";
import { UserBadgesPanel } from "@/components/user-badges-panel";
import { ReputationSnapshotCard } from "@/components/reputation-snapshot-card";
import type {
  EarnedEmojiBadge,
  UserBadgesResponse,
} from "@/components/commenter-badges-inline";
import { formatMicroUsdc } from "@/lib/format";
import {
  FTDP_CONSENT_CHANGED_EVENT,
  FTDP_CONSENT_STORAGE_KEY,
} from "@/components/ftdp-compliance-script";

type LegacyBadge = {
  key: string;
  label: string;
  emoji: string;
};

type MeResponse = {
  id: string;
  username: string | null;
  about: string;
  email: string | null;
  emailNotifications: boolean;
  ftdpConsentGranted?: boolean;
  karma: number;
  createdAt: string;
  commentCount: number;
  walletAddress: string | null;
  ethWalletAddress: string | null;
  preferredPayoutChain: string;
  reputationMicroUsdc: string;
  badges?: LegacyBadge[];
  // Stage 2 fields from cp-badges-apis (optional defensively)
  badgeCatalog?: UserBadgesResponse;
  earnedBadges?: EarnedEmojiBadge[];
  streakDays?: number;
  humanityVerified?: boolean;
  gitcoinVerified?: boolean;
  gitcoinScore?: number | null;
  og69Verified?: boolean;
  twitterConnected?: boolean;
  twitterUsername?: string | null;
  humanVerification?: HumanityStatusPayload;
};

export default function ProfilePage() {
  const {
    ready,
    authenticated,
    login,
    linkWallet,
    getAccessToken,
    privyClientConfigured,
    solanaWalletAddress,
  } = useAppAuth();

  const [me, setMe] = useState<MeResponse | null>(null);
  const [liveHumanity, setLiveHumanity] =
    useState<HumanityStatusPayload | null>(null);
  const [liveBadges, setLiveBadges] = useState<UserBadgesResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const aboutTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Account details form states (matching Top News profileContent)
  const [editingUsername, setEditingUsername] = useState(false);
  const [usernameInput, setUsernameInput] = useState("");
  const [usernameError, setUsernameError] = useState<string | null>(null);
  const [usernameSaving, setUsernameSaving] = useState(false);

  const [aboutInput, setAboutInput] = useState("");
  const [aboutSavedMsg, setAboutSavedMsg] = useState<string | null>(null);
  const [aboutSaving, setAboutSaving] = useState(false);

  const [changeEmail, setChangeEmail] = useState(false);
  const [emailInput, setEmailInput] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [emailSaving, setEmailSaving] = useState(false);

  const [emailNotifications, setEmailNotifications] = useState(true);
  const [notifSaving, setNotifSaving] = useState(false);
  const [notifSavedMsg, setNotifSavedMsg] = useState<string | null>(null);

  const [ftdpConsentGranted, setFtdpConsentGranted] = useState(true);
  const [ftdpSaving, setFtdpSaving] = useState(false);
  const [ftdpSavedMsg, setFtdpSavedMsg] = useState<string | null>(null);

  const syncLocalFtdpConsent = useCallback((granted: boolean) => {
    try {
      window.localStorage.setItem(FTDP_CONSENT_STORAGE_KEY, String(granted));
    } catch {
      // Ignore storage quota/privacy-mode errors
    }
    try {
      window.dispatchEvent(
        new CustomEvent(FTDP_CONSENT_CHANGED_EVENT, { detail: { granted } }),
      );
    } catch {
      // Ignore non-browser environments
    }
  }, []);

  const loadProfile = useCallback(async () => {
    if (!ready || !privyClientConfigured || !authenticated) {
      setMe(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const token = await getAccessToken();
      if (!token) return;
      const res = await fetch("/api/me", {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (!res.ok) {
        setError("Could not load profile.");
        return;
      }
      const data = (await res.json()) as MeResponse;
      setMe(data);
      if (data.humanVerification) {
        setLiveHumanity(data.humanVerification);
      }
      if (data.badgeCatalog) {
        setLiveBadges(data.badgeCatalog);
      }
      setAboutInput(data.about || "");
      setUsernameInput(data.username || "");
      setEmailInput(data.email || "");
      setEmailNotifications(Boolean(data.emailNotifications));
      const loadedFtdpConsent = data.ftdpConsentGranted !== false;
      setFtdpConsentGranted(loadedFtdpConsent);
      syncLocalFtdpConsent(loadedFtdpConsent);
    } catch {
      setError("Could not load profile.");
    } finally {
      setLoading(false);
    }
  }, [ready, privyClientConfigured, authenticated, getAccessToken, syncLocalFtdpConsent]);

  useEffect(() => {
    void loadProfile();
  }, [loadProfile]);

  async function patchMe(
    payload: Record<string, unknown>
  ): Promise<MeResponse | null> {
    const token = await getAccessToken();
    if (!token) {
      login();
      return null;
    }
    const res = await fetch("/api/me", {
      method: "PATCH",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
    const json = (await res.json().catch(() => null)) as
      | (MeResponse & { error?: string })
      | null;
    if (!res.ok) {
      throw new Error(json?.error || `Update failed (${res.status})`);
    }
    if (json) {
      setMe(json);
    }
    return json;
  }

  async function handleSaveUsername() {
    setUsernameError(null);
    setUsernameSaving(true);
    try {
      const updated = await patchMe({ username: usernameInput });
      if (updated) {
        setEditingUsername(false);
        window.dispatchEvent(new Event("cp-username-updated"));
      }
    } catch (err) {
      setUsernameError(
        err instanceof Error ? err.message : "Could not update username."
      );
    } finally {
      setUsernameSaving(false);
    }
  }

  async function handleSaveAbout() {
    setAboutSaving(true);
    setAboutSavedMsg(null);
    try {
      const updated = await patchMe({ about: aboutInput });
      if (updated) {
        setAboutSavedMsg("Saved");
        setTimeout(() => setAboutSavedMsg(null), 2000);
      }
    } catch {
      setAboutSavedMsg("Error saving");
    } finally {
      setAboutSaving(false);
    }
  }

  async function handleSaveEmail() {
    const clean = emailInput.trim().toLowerCase();
    if (clean && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean)) {
      setEmailError("Please enter a valid email address.");
      return;
    }
    setEmailError(null);
    setEmailSaving(true);
    try {
      const updated = await patchMe({ email: clean });
      if (updated) {
        setChangeEmail(false);
      }
    } catch (err) {
      setEmailError(
        err instanceof Error ? err.message : "Could not update email."
      );
    } finally {
      setEmailSaving(false);
    }
  }

  async function handleToggleEmailNotifications(next: boolean) {
    if (notifSaving) return;
    setNotifSaving(true);
    setEmailNotifications(next);
    setNotifSavedMsg(null);
    try {
      const updated = await patchMe({ emailNotifications: next });
      if (!updated) {
        setEmailNotifications(!next);
        setNotifSavedMsg("Sign in required");
        return;
      }
      setEmailNotifications(Boolean(updated.emailNotifications));
      setNotifSavedMsg("Saved");
      setTimeout(() => setNotifSavedMsg(null), 2000);
    } catch {
      setEmailNotifications(!next);
      setNotifSavedMsg("Error saving");
    } finally {
      setNotifSaving(false);
    }
  }

  async function handleToggleFtdpConsent(next: boolean) {
    if (ftdpSaving) return;
    setFtdpSaving(true);
    setFtdpConsentGranted(next);
    setFtdpSavedMsg(null);
    try {
      const updated = await patchMe({ ftdpConsentGranted: next });
      if (!updated) {
        setFtdpConsentGranted(!next);
        setFtdpSavedMsg("Sign in required");
        return;
      }
      const persisted = updated.ftdpConsentGranted !== false;
      setFtdpConsentGranted(persisted);
      syncLocalFtdpConsent(persisted);
      setFtdpSavedMsg(persisted ? "Enabled" : "Disabled");
      setTimeout(() => setFtdpSavedMsg(null), 2500);
    } catch {
      setFtdpConsentGranted(!next);
      setFtdpSavedMsg("Error saving");
    } finally {
      setFtdpSaving(false);
    }
  }

  const handleNavigateSection = useCallback(
    (
      sectionId: "usdc-wallets" | "connected-wallets" | "account-bio-section"
    ) => {
      const el = document.getElementById(sectionId);
      if (el) {
        el.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      if (sectionId === "account-bio-section") {
        window.setTimeout(() => {
          aboutTextareaRef.current?.focus();
        }, 250);
      }
    },
    []
  );

  const displaySolWallet = me?.walletAddress || solanaWalletAddress;
  const effectiveHumanityVerified = Boolean(
    liveHumanity?.humanityVerified ??
      liveBadges?.humanityVerified ??
      me?.humanityVerified
  );
  const effectiveGitcoinVerified = Boolean(
    liveHumanity?.gitcoinVerified ??
      liveBadges?.gitcoinVerified ??
      me?.gitcoinVerified
  );
  const effectiveGitcoinScore =
    liveHumanity?.gitcoinScore ??
    liveBadges?.gitcoinScore ??
    me?.gitcoinScore ??
    null;
  const effectiveStreakDays =
    liveBadges?.streakDays ?? me?.streakDays ?? 0;
  const effectiveOg69 = Boolean(
    liveBadges?.og69Verified ?? me?.og69Verified
  );
  const effectiveTwitterUsername =
    liveBadges?.twitterUsername ?? me?.twitterUsername ?? null;

  return (
    <AppShell wide>
      <SiteHeader />
      <NavPills active="domains" />

      {!privyClientConfigured ? (
        <section className="card">
          <p className="info-text">Authentication is not configured.</p>
        </section>
      ) : !ready ? (
        <section className="card">
          <p className="info-text">Loading profile…</p>
        </section>
      ) : !authenticated ? (
        <section className="card space-y-3">
          <h2 className="section-heading">Your Profile</h2>
          <p className="info-text">
            Sign in to access your Comment Protocol profile dashboard, Proof of
            Humanity verification, collectible commenter badges, 3 USDC wallets,
            and account settings.
          </p>
          <button
            type="button"
            onClick={() => login()}
            className="cursor-pointer border-2 border-zinc-900 bg-blue-700 px-4 py-2 text-xs font-black text-white shadow-[2px_2px_0_#18181b] hover:bg-blue-800"
          >
            Sign In / Connect
          </button>
        </section>
      ) : error ? (
        <section className="card space-y-2">
          <p className="text-sm font-semibold text-red-700">{error}</p>
          <button
            type="button"
            onClick={() => void loadProfile()}
            className="cursor-pointer border-2 border-zinc-900 bg-white px-3 py-1 text-xs font-bold text-zinc-900 hover:bg-zinc-100"
          >
            Retry
          </button>
        </section>
      ) : loading || !me ? (
        <section className="card">
          <p className="info-text">Loading profile…</p>
        </section>
      ) : (
        <div className="space-y-4">
          {/* 1. Profile Header & Quick Navigation Bar (TopNews parity) */}
          <section className="card">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-xl font-black text-zinc-900">
                    {me.username || "No username yet"}
                  </h2>
                  {effectiveOg69 ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-amber-400 bg-amber-50 px-2 py-0.5 text-[11px] font-bold text-amber-900">
                      👑 OG69
                    </span>
                  ) : null}
                  {effectiveStreakDays >= 2 ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-orange-300 bg-orange-50 px-2 py-0.5 text-[11px] font-bold text-orange-800">
                      🔥 {effectiveStreakDays}-day streak
                    </span>
                  ) : null}
                  {effectiveHumanityVerified ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-emerald-400 bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-800">
                      ✓ 🖐️ Humanity Verified
                    </span>
                  ) : null}
                  {effectiveGitcoinVerified ? (
                    <span className="inline-flex items-center gap-1 rounded-full border border-blue-300 bg-blue-50 px-2 py-0.5 text-[11px] font-bold text-blue-800">
                      ✓ 🪪 Gitcoin Passport
                      {typeof effectiveGitcoinScore === "number"
                        ? ` (${effectiveGitcoinScore.toFixed(1)})`
                        : ""}
                    </span>
                  ) : null}
                  {effectiveTwitterUsername ? (
                    <a
                      href={`https://x.com/${encodeURIComponent(effectiveTwitterUsername)}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 rounded-full border border-sky-300 bg-sky-50 px-2 py-0.5 text-[11px] font-bold text-sky-800 hover:underline"
                    >
                      🐦 @{effectiveTwitterUsername}
                    </a>
                  ) : null}
                  {BigInt(me.reputationMicroUsdc || "0") > BigInt(0) && (
                    <span className="rounded-full border border-blue-700 bg-blue-50 px-2 py-0.5 font-mono text-[11px] font-bold text-blue-800">
                      {formatMicroUsdc(me.reputationMicroUsdc)} Rep
                    </span>
                  )}
                  {!liveBadges &&
                    Array.isArray(me.badges) &&
                    me.badges.map((badge) => (
                      <span
                        key={badge.key}
                        title={badge.label}
                        className="inline-flex items-center gap-1 rounded-full border border-zinc-300 bg-zinc-50 px-2 py-0.5 text-[11px] font-semibold text-zinc-800"
                      >
                        <span>{badge.emoji}</span>
                        <span>{badge.label}</span>
                      </span>
                    ))}
                </div>
                <p className="mt-1 text-xs text-zinc-600">
                  Joined{" "}
                  {new Date(me.createdAt).toLocaleDateString(undefined, {
                    year: "numeric",
                    month: "short",
                    day: "numeric",
                  })}{" "}
                  · <strong className="text-zinc-900">{me.karma}</strong> karma
                  ·{" "}
                  <strong className="text-zinc-900">{me.commentCount}</strong>{" "}
                  {me.commentCount === 1 ? "comment" : "comments"}
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 text-xs">
                <button
                  type="button"
                  onClick={() => linkWallet()}
                  className="cursor-pointer border-2 border-zinc-900 bg-blue-700 px-3 py-1.5 font-black text-white shadow-[2px_2px_0_#18181b] hover:bg-blue-800"
                >
                  + Connect Wallet
                </button>
                <Link
                  href="/pools"
                  className="border-2 border-zinc-900 bg-emerald-600 px-3 py-1.5 font-black text-white shadow-[2px_2px_0_#18181b] hover:bg-emerald-700"
                >
                  💰 Prize Pools
                </Link>
                {me.username ? (
                  <Link
                    href={`/user/${encodeURIComponent(me.username)}`}
                    className="border-2 border-zinc-900 bg-white px-3 py-1.5 font-bold text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
                  >
                    Public Profile
                  </Link>
                ) : null}
                {displaySolWallet ? (
                  <Link
                    href={`/passport/${encodeURIComponent(displaySolWallet)}`}
                    className="border-2 border-zinc-900 bg-white px-3 py-1.5 font-bold text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
                  >
                    Passport
                  </Link>
                ) : null}
              </div>
            </div>
          </section>

          {/* 2. Proof of Humanity Verification (Humanity Protocol + Mobile QR + Gitcoin Passport) */}
          <HumanityVerifyWidget
            id="humanity-verification"
            returnTo="/profile#humanity-verification"
            onStatusChange={setLiveHumanity}
          />

          {/* 3. Interactive Commenter Badges Showcase */}
          <UserBadgesPanel
            isOwner
            username={me.username}
            initialData={me.badgeCatalog ?? null}
            onBadgesLoaded={setLiveBadges}
            onNavigateSection={handleNavigateSection}
          />

          {/* 3b. Daily On-Chain Reputation Snapshot (WebCrypto RFC-6962 verification + Solana PDA Sync) */}
          {me?.walletAddress ? (
            <ReputationSnapshotCard wallet={me.walletAddress} isOwner={true} />
          ) : null}

          {/* 4. Three USDC Wallets + Collect Button next to Comment Earnings */}
          <div id="usdc-wallets">
            <UsdcWalletsPanel />
          </div>

          {/* 5. Multi-Wallet Connected Wallets Section (OpenSea-style) */}
          <ConnectedWalletsPanel
            primarySolanaWallet={me.walletAddress}
            primaryEthWallet={me.ethWalletAddress}
            onPrimaryUpdated={loadProfile}
          />

          {/* 6. Account Details (Username, About, Email & Alerts) */}
          <section className="card space-y-4">
            <h3 className="text-sm font-black uppercase tracking-wider text-zinc-900">
              Account Details
            </h3>

            {/* Username */}
            <div className="space-y-1.5">
              <p className="text-xs font-bold text-zinc-700">Username</p>
              {editingUsername ? (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={usernameInput}
                    onChange={(e) => setUsernameInput(e.target.value)}
                    placeholder="Choose a username (3–20 chars)"
                    className="w-56 rounded border-2 border-zinc-900 px-2.5 py-1 text-xs text-zinc-900"
                  />
                  <button
                    type="button"
                    disabled={usernameSaving}
                    onClick={() => void handleSaveUsername()}
                    className="cursor-pointer border-2 border-zinc-900 bg-zinc-900 px-3 py-1 text-xs font-bold text-white hover:bg-zinc-800 disabled:opacity-50"
                  >
                    {usernameSaving ? "Saving…" : "Save Username"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingUsername(false);
                      setUsernameError(null);
                      setUsernameInput(me.username || "");
                    }}
                    className="cursor-pointer border-2 border-zinc-900 bg-white px-3 py-1 text-xs font-bold text-zinc-900 hover:bg-zinc-100"
                  >
                    Cancel
                  </button>
                  {usernameError && (
                    <p className="w-full text-xs font-semibold text-red-700">
                      {usernameError}
                    </p>
                  )}
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-3 text-sm">
                  <span className="font-bold text-zinc-900">
                    {me.username || "No username set"}
                  </span>
                  <button
                    type="button"
                    onClick={() => setEditingUsername(true)}
                    className="cursor-pointer rounded border border-zinc-400 bg-white px-2.5 py-0.5 text-xs font-semibold text-zinc-800 hover:bg-zinc-100"
                  >
                    {me.username ? "Change Username" : "Set Username"}
                  </button>
                </div>
              )}
            </div>

            {/* About */}
            <div
              id="account-bio-section"
              className="space-y-1.5 border-t border-zinc-200 pt-3"
            >
              <p className="text-xs font-bold text-zinc-700">
                About{" "}
                {aboutSavedMsg ? (
                  <span className="font-normal text-emerald-700">
                    ({aboutSavedMsg})
                  </span>
                ) : null}
              </p>
              <textarea
                ref={aboutTextareaRef}
                value={aboutInput}
                onChange={(e) => setAboutInput(e.target.value)}
                rows={4}
                maxLength={2000}
                placeholder="Tell Comment Protocol about yourself…"
                className="w-full max-w-xl rounded border-2 border-zinc-900 bg-white p-2 text-xs text-zinc-900"
              />
              <div>
                <button
                  type="button"
                  disabled={aboutSaving}
                  onClick={() => void handleSaveAbout()}
                  className="cursor-pointer border-2 border-zinc-900 bg-white px-3 py-1 text-xs font-bold text-zinc-900 hover:bg-zinc-100 disabled:opacity-50"
                >
                  {aboutSaving
                    ? "Saving…"
                    : me.about
                      ? "Update About"
                      : "Save About"}
                </button>
              </div>
            </div>

            {/* Email & Notifications */}
            <div className="space-y-2 border-t border-zinc-200 pt-3">
              <p className="text-xs font-bold text-zinc-700">Email</p>
              {changeEmail ? (
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="email"
                    value={emailInput}
                    onChange={(e) => setEmailInput(e.target.value)}
                    placeholder={me.email || "Enter your email"}
                    className="w-64 rounded border-2 border-zinc-900 px-2.5 py-1 text-xs text-zinc-900"
                  />
                  <button
                    type="button"
                    disabled={emailSaving}
                    onClick={() => void handleSaveEmail()}
                    className="cursor-pointer border-2 border-zinc-900 bg-zinc-900 px-3 py-1 text-xs font-bold text-white hover:bg-zinc-800 disabled:opacity-50"
                  >
                    {emailSaving ? "Saving…" : "Save Email"}
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setChangeEmail(false);
                      setEmailError(null);
                      setEmailInput(me.email || "");
                    }}
                    className="cursor-pointer border-2 border-zinc-900 bg-white px-3 py-1 text-xs font-bold text-zinc-900 hover:bg-zinc-100"
                  >
                    Cancel
                  </button>
                  {emailError && (
                    <p className="w-full text-xs font-semibold text-red-700">
                      {emailError}
                    </p>
                  )}
                </div>
              ) : (
                <div className="flex flex-wrap items-center gap-3 text-xs">
                  <span className="text-zinc-800">
                    {me.email || "No email provided"}
                  </span>
                  <button
                    type="button"
                    onClick={() => setChangeEmail(true)}
                    className="cursor-pointer rounded border border-zinc-400 bg-white px-2.5 py-0.5 text-xs font-semibold text-zinc-800 hover:bg-zinc-100"
                  >
                    {me.email ? "Change Email" : "Add Email"}
                  </button>
                </div>
              )}

              <label className="inline-flex cursor-pointer items-center gap-2 pt-1 text-xs text-zinc-800">
                <input
                  type="checkbox"
                  checked={emailNotifications}
                  disabled={notifSaving}
                  onChange={(e) =>
                    void handleToggleEmailNotifications(e.target.checked)
                  }
                />
                Email me for USDC tips, daily prize pool awards, and replies
                {notifSavedMsg ? (
                  <span className="text-emerald-700">({notifSavedMsg})</span>
                ) : null}
              </label>
            </div>

            {/* Browser Extension FTDP Data Union Streaming */}
            <div className="space-y-1.5 border-t border-zinc-200 pt-3">
              <p className="text-xs font-bold text-zinc-700">
                Extension Privacy &amp; FTDP Data Union Sharing
              </p>
              <label className="inline-flex cursor-pointer items-start gap-2 pt-0.5 text-xs text-zinc-800">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={ftdpConsentGranted}
                  disabled={ftdpSaving}
                  onChange={(e) =>
                    void handleToggleFtdpConsent(e.target.checked)
                  }
                />
                <span>
                  Contribute anonymous zero-PII coarse topic signals from the
                  Comment Protocol browser extension to FTDP Data Unions (96.5%
                  open-web publishers / 3.5% foundation)
                  {ftdpSavedMsg ? (
                    <span className="ml-1.5 text-emerald-700">
                      ({ftdpSavedMsg})
                    </span>
                  ) : null}
                </span>
              </label>
              <p className="text-[11px] leading-relaxed text-zinc-500">
                Enabled by default. Protected by a fail-closed local firewall
                (blocks banking, medical, email, auth, crypto, gov, cloud docs,
                adult, localhost, and incognito tabs), zero keystroke or form
                field access, Edge Local Differential Privacy (k-RR, &epsilon; =
                3.0), and 6-hour rotating anonymous node IDs. Raw URLs, titles,
                and PII are never stored or transmitted. Unchecking immediately
                disables web FTDP telemetry in this browser and pauses extension
                streaming (clearing queued batches once synced to the extension,
                typically within 15 minutes or immediately on next extension
                sync).
              </p>
            </div>
          </section>
        </div>
      )}
    </AppShell>
  );
}
