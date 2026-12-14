"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { useAppAuth } from "@/components/app-auth-context";
import { formatMicroUsdc } from "@/lib/format";
import { useCopyFeedback } from "@/lib/clipboard";

type SponsorDirectoryItem = {
  id: string;
  hostname: string;
  domainHostname: string;
  brandName: string;
  description: string;
  ctaLabel: string;
  ctaUrl: string;
  pinnedNote: string;
  verifiedAt: string | null;
  ownerUsername: string | null;
  commentCount: number;
  poolBalanceMicroUsdc: string;
  dailyPayoutMicroUsdc: string;
};

type MyClaimItem = {
  id: string;
  hostname: string;
  domainHostname: string;
  verified: boolean;
  verifiedAt: string | null;
  brandName: string;
  description: string;
  ctaLabel: string;
  ctaUrl: string;
  pinnedNote: string;
  txtHost: string;
  fallbackTxtHost: string;
  txtValue: string;
  commentCount: number;
  poolBalanceMicroUsdc: string;
};

type ChallengeResponse = {
  hostname: string;
  domainHostname: string;
  txtHost: string;
  fallbackTxtHost: string;
  txtValue: string;
  verified: boolean;
  isOwner: boolean;
  alreadyClaimedByOther: boolean;
  error?: string;
};

type DnsCheckDiagnostic = {
  host: string;
  recordCount: number;
};

export function SponsorsClient({
  initialHostname = "",
}: {
  initialHostname?: string;
}) {
  const { ready, authenticated, login, getAccessToken } = useAppAuth();

  const [sponsors, setSponsors] = useState<SponsorDirectoryItem[]>([]);
  const [myClaims, setMyClaims] = useState<MyClaimItem[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  // Claim / DNS challenge state
  const [domainInput, setDomainInput] = useState(initialHostname);
  const [challengeLoading, setChallengeLoading] = useState(false);
  const [challenge, setChallenge] = useState<ChallengeResponse | null>(null);
  const [challengeError, setChallengeError] = useState<string | null>(null);

  // Verify DNS state
  const [verifying, setVerifying] = useState(false);
  const [verifyMessage, setVerifyMessage] = useState<string | null>(null);
  const [verifySuccess, setVerifySuccess] = useState(false);
  const [checkedHosts, setCheckedHosts] = useState<DnsCheckDiagnostic[]>([]);

  // Editor state for a verified domain
  const [editingHost, setEditingHost] = useState<string | null>(null);
  const [brandName, setBrandName] = useState("");
  const [description, setDescription] = useState("");
  const [ctaLabel, setCtaLabel] = useState("");
  const [ctaUrl, setCtaUrl] = useState("");
  const [pinnedNote, setPinnedNote] = useState("");
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileNotice, setProfileNotice] = useState<{
    kind: "ok" | "err";
    text: string;
  } | null>(null);

  const { copiedKey, copyText } = useCopyFeedback(1800);

  const loadSponsors = useCallback(async () => {
    setLoadingList(true);
    setListError(null);
    try {
      const headers: Record<string, string> = {};
      if (authenticated) {
        const token = await getAccessToken();
        if (token) headers.Authorization = `Bearer ${token}`;
      }
      const res = await fetch("/api/sponsors", { headers, cache: "no-store" });
      const data = (await res.json().catch(() => null)) as {
        sponsors?: SponsorDirectoryItem[];
        myClaims?: MyClaimItem[];
        error?: string;
      } | null;
      if (!res.ok) {
        setListError(data?.error || `Could not load verified sponsors (${res.status})`);
        return;
      }
      setSponsors(data?.sponsors ?? []);
      setMyClaims(data?.myClaims ?? []);
    } catch {
      setListError("Network error while loading verified sponsors.");
    } finally {
      setLoadingList(false);
    }
  }, [authenticated, getAccessToken]);

  useEffect(() => {
    if (!ready) return;
    void loadSponsors();
  }, [ready, loadSponsors]);

  const openEditorForClaim = useCallback((claim: MyClaimItem) => {
    setEditingHost(claim.hostname);
    setBrandName(claim.brandName || claim.hostname);
    setDescription(claim.description || "");
    setCtaLabel(claim.ctaLabel || "");
    setCtaUrl(claim.ctaUrl || "");
    setPinnedNote(claim.pinnedNote || "");
    setProfileNotice(null);
  }, []);

  const handleGenerateChallenge = async (e: React.FormEvent) => {
    e.preventDefault();
    setChallengeError(null);
    setVerifyMessage(null);
    setVerifySuccess(false);
    setCheckedHosts([]);

    if (!authenticated) {
      login();
      return;
    }
    const trimmed = domainInput.trim();
    if (!trimmed) {
      setChallengeError("Enter your website domain (e.g. yoursite.com).");
      return;
    }

    setChallengeLoading(true);
    try {
      const token = await getAccessToken();
      if (!token) {
        setChallengeError("Please sign in again to continue.");
        return;
      }
      const res = await fetch("/api/sponsors/challenge", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ hostname: trimmed }),
      });
      const data = (await res.json().catch(() => null)) as ChallengeResponse | null;
      if (!res.ok || !data) {
        setChallengeError(data?.error || `Could not create DNS challenge (${res.status}).`);
        return;
      }
      setChallenge(data);
      if (data.verified && data.isOwner) {
        setVerifySuccess(true);
        setVerifyMessage(`✓ ${data.hostname} is already DNS-verified under your account.`);
      }
      await loadSponsors();
    } catch {
      setChallengeError("Network error while creating DNS verification record.");
    } finally {
      setChallengeLoading(false);
    }
  };

  const handleVerifyDns = async (hostname: string) => {
    if (!authenticated) {
      login();
      return;
    }
    setVerifying(true);
    setVerifyMessage(null);
    setVerifySuccess(false);
    setCheckedHosts([]);
    try {
      const token = await getAccessToken();
      if (!token) {
        setVerifyMessage("Please sign in again to verify DNS.");
        return;
      }
      const res = await fetch("/api/sponsors/verify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ hostname }),
      });
      const data = (await res.json().catch(() => null)) as {
        ok?: boolean;
        verified?: boolean;
        matchedHost?: string;
        error?: string;
        checkedHosts?: DnsCheckDiagnostic[];
        sponsor?: {
          hostname: string;
          brandName: string;
          description: string;
          ctaLabel: string;
          ctaUrl: string;
          pinnedNote: string;
        };
      } | null;

      if (data?.checkedHosts) setCheckedHosts(data.checkedHosts);

      if (res.ok && data?.ok && data.verified) {
        setVerifySuccess(true);
        setVerifyMessage(
          `✓ Verified via DNS TXT on ${data.matchedHost ?? hostname}! You can now customize your sponsor banner & pinned message below.`
        );
        if (data.sponsor) {
          setEditingHost(data.sponsor.hostname);
          setBrandName(data.sponsor.brandName || data.sponsor.hostname);
          setDescription(data.sponsor.description || "");
          setCtaLabel(data.sponsor.ctaLabel || "");
          setCtaUrl(data.sponsor.ctaUrl || "");
          setPinnedNote(data.sponsor.pinnedNote || "");
          setProfileNotice(null);
        }
        setChallenge((prev) => (prev ? { ...prev, verified: true, isOwner: true } : prev));
        await loadSponsors();
      } else {
        setVerifySuccess(false);
        setVerifyMessage(
          data?.error || "TXT record not found yet. Wait a minute for DNS propagation and try again."
        );
      }
    } catch {
      setVerifyMessage("Network error while checking DNS TXT records.");
    } finally {
      setVerifying(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingHost) return;
    if (!authenticated) {
      login();
      return;
    }
    setSavingProfile(true);
    setProfileNotice(null);
    try {
      const token = await getAccessToken();
      if (!token) {
        setProfileNotice({ kind: "err", text: "Please sign in again to save." });
        return;
      }
      const res = await fetch(
        `/api/sponsors/${encodeURIComponent(editingHost)}`,
        {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            brandName,
            description,
            ctaLabel,
            ctaUrl,
            pinnedNote,
          }),
        }
      );
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok) {
        setProfileNotice({
          kind: "err",
          text: data?.error || `Could not save sponsor settings (${res.status}).`,
        });
        return;
      }
      setProfileNotice({
        kind: "ok",
        text: `Saved! Your verified sponsor banner is live on ${editingHost}.`,
      });
      await loadSponsors();
    } catch {
      setProfileNotice({
        kind: "err",
        text: "Network error while saving sponsor settings.",
      });
    } finally {
      setSavingProfile(false);
    }
  };

  const activeClaimForEditor = editingHost
    ? myClaims.find((c) => c.hostname === editingHost) ?? null
    : null;

  return (
    <div className="w-full min-w-0 space-y-5">
      {/* Hero Banner */}
      <section className="card w-full min-w-0 !bg-white">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            <span className="inline-flex items-center gap-1 rounded border border-zinc-900 bg-amber-200 px-2 py-0.5 text-[11px] font-bold uppercase tracking-wider text-zinc-900">
              Domain Sponsors
            </span>
            <h1 className="mt-2 text-xl sm:text-2xl font-black tracking-tight text-zinc-900">
              Claim Your Website &amp; Sponsor Your Comment Thread
            </h1>
            <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-zinc-700">
              Prove domain ownership in 60 seconds with a single DNS TXT record.
              Verified domain sponsors get an official badge, custom header banner,
              call-to-action button, and pinned message on their Comment Protocol
              thread and embedded widgets — and can seed a USDC prize pool that
              pays their Top 30 commenters every day.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <Link
              href="/developers"
              className="inline-flex items-center gap-1.5 rounded border-2 border-zinc-900 bg-zinc-900 px-3.5 py-2 text-xs font-bold text-white shadow-[2px_2px_0_0_rgba(0,0,0,0.2)] hover:bg-zinc-800"
            >
              &lt;/&gt; Embed Comments on Your Site
            </Link>
            <Link
              href="/pools"
              className="inline-flex items-center gap-1.5 rounded border-2 border-zinc-900 bg-white px-3.5 py-2 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_0_#18181b] hover:bg-amber-50"
            >
              💰 View All Prize Pools
            </Link>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div className="rounded border-2 border-zinc-900 bg-[#f6f6ef] p-3">
            <div className="text-xs font-black uppercase tracking-wider text-zinc-900">
              1. Verify DNS TXT
            </div>
            <p className="mt-1 text-xs text-zinc-700">
              Add one TXT record at <code>_commentprotocol.yourdomain.com</code>.
              Instant cryptographic proof — no code changes required.
            </p>
          </div>
          <div className="rounded border-2 border-zinc-900 bg-[#f6f6ef] p-3">
            <div className="text-xs font-black uppercase tracking-wider text-zinc-900">
              2. Customize Banner &amp; Pin
            </div>
            <p className="mt-1 text-xs text-zinc-700">
              Display your verified brand name, official pinned note, and an
              <code>https://</code> CTA button on your thread and embeds.
            </p>
          </div>
          <div className="rounded border-2 border-zinc-900 bg-[#f6f6ef] p-3">
            <div className="text-xs font-black uppercase tracking-wider text-zinc-900">
              3. Fund USDC Prize Pool
            </div>
            <p className="mt-1 text-xs text-zinc-700">
              Top up your domain&apos;s USDC prize pool on Solana or Ethereum. 1%
              drips daily to the Top 30 upvoted human commenters.
            </p>
          </div>
        </div>
      </section>

      {/* Claim Your Domain Flow */}
      <section className="card w-full min-w-0 !bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-zinc-900 pb-3">
          <div>
            <h2 className="text-base font-black uppercase tracking-wide text-zinc-900">
              Claim Your Domain
            </h2>
            <p className="text-xs text-zinc-600">
              Free DNS verification for publishers, startups, newsletters, and open-source projects.
            </p>
          </div>
          {!authenticated && ready && (
            <button
              type="button"
              onClick={() => login()}
              className="rounded border-2 border-zinc-900 bg-amber-300 px-3 py-1.5 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_0_#18181b] hover:bg-amber-200 cursor-pointer"
            >
              Sign in to Claim
            </button>
          )}
        </div>

        <form onSubmit={handleGenerateChallenge} className="mt-4 flex flex-col gap-2.5 sm:flex-row">
          <input
            type="text"
            value={domainInput}
            onChange={(e) => setDomainInput(e.target.value)}
            placeholder="yourdomain.com"
            aria-label="Domain name to claim"
            className="min-w-0 flex-1 rounded border-2 border-zinc-900 bg-white px-3 py-2 font-mono text-sm text-zinc-900 placeholder:text-zinc-400 focus:outline-none focus:ring-2 focus:ring-amber-400"
          />
          <button
            type="submit"
            disabled={challengeLoading}
            className="shrink-0 rounded border-2 border-zinc-900 bg-zinc-900 px-4 py-2 text-xs font-bold uppercase tracking-wider text-white shadow-[2px_2px_0_0_rgba(0,0,0,0.2)] hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
          >
            {challengeLoading
              ? "Generating…"
              : authenticated
              ? "Generate DNS Record"
              : "Sign In & Generate DNS Record"}
          </button>
        </form>

        {challengeError && (
          <div className="mt-3 rounded border-2 border-red-700 bg-red-50 px-3 py-2 text-xs font-medium text-red-800">
            {challengeError}
          </div>
        )}

        {challenge && (
          <div className="mt-4 rounded border-2 border-zinc-900 bg-[#f6f6ef] p-3.5 sm:p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm font-black text-zinc-900">
                  {challenge.hostname}
                </span>
                {challenge.verified && challenge.isOwner ? (
                  <span className="rounded bg-emerald-700 px-2 py-0.5 text-[10px] font-bold uppercase text-white">
                    ✓ Verified
                  </span>
                ) : (
                  <span className="rounded bg-amber-300 px-2 py-0.5 text-[10px] font-bold uppercase text-zinc-900">
                    Pending DNS
                  </span>
                )}
              </div>
              <Link
                href={`/thread/${encodeURIComponent(challenge.domainHostname)}`}
                className="text-xs font-bold text-zinc-700 underline hover:text-zinc-950"
              >
                Open thread →
              </Link>
            </div>

            {challenge.alreadyClaimedByOther && (
              <div className="rounded border border-amber-700 bg-amber-50 px-3 py-2 text-xs text-amber-900">
                This domain currently has a verified sponsor under another account.
                Publishing the TXT record below and clicking Verify DNS will transfer
                verified ownership to your account.
              </div>
            )}

            <p className="text-xs text-zinc-700">
              Add a <strong>TXT</strong> record in your DNS provider (Cloudflare, Namecheap,
              Route 53, GoDaddy, Porkbun, Vercel DNS) with these values:
            </p>

            <div className="overflow-x-auto rounded border border-zinc-300 bg-white">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-zinc-200 bg-zinc-50 text-[10px] font-bold uppercase tracking-wider text-zinc-600">
                    <th className="px-3 py-2">Type</th>
                    <th className="px-3 py-2">Host / Name</th>
                    <th className="px-3 py-2">Value</th>
                    <th className="px-3 py-2 text-right">Copy</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-200 font-mono">
                  <tr>
                    <td className="px-3 py-2 font-bold text-zinc-900">TXT</td>
                    <td className="px-3 py-2 break-all text-zinc-900">
                      {challenge.txtHost}
                      <div className="mt-0.5 font-sans text-[11px] text-zinc-500">
                        (In Cloudflare/Namecheap, enter <code>_commentprotocol</code> as Name — or place on root <code>@</code> / <code>{challenge.fallbackTxtHost}</code>)
                      </div>
                    </td>
                    <td className="px-3 py-2 break-all text-emerald-900 font-semibold">
                      {challenge.txtValue}
                    </td>
                    <td className="px-3 py-2 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => copyText("txtValue", challenge.txtValue)}
                        className="rounded border border-zinc-900 bg-white px-2.5 py-1 font-sans text-[11px] font-bold text-zinc-900 hover:bg-amber-100 cursor-pointer"
                      >
                        {copiedKey === "txtValue" ? "Copied ✓" : "Copy Value"}
                      </button>
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>

            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                disabled={verifying}
                onClick={() => handleVerifyDns(challenge.hostname)}
                className="rounded border-2 border-zinc-900 bg-emerald-600 px-4 py-2 text-xs font-bold uppercase tracking-wider text-white shadow-[2px_2px_0_0_#18181b] hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
              >
                {verifying ? "Checking Live DNS…" : "Verify DNS Record"}
              </button>
              <button
                type="button"
                onClick={() => copyText("txtHost", "_commentprotocol")}
                className="rounded border border-zinc-400 bg-white px-3 py-2 text-xs font-semibold text-zinc-800 hover:bg-zinc-50 cursor-pointer"
              >
                {copiedKey === "txtHost" ? "Copied _commentprotocol ✓" : "Copy Host (_commentprotocol)"}
              </button>
            </div>

            {verifyMessage && (
              <div
                className={`rounded border-2 px-3 py-2 text-xs font-medium ${
                  verifySuccess
                    ? "border-emerald-700 bg-emerald-50 text-emerald-900"
                    : "border-amber-700 bg-amber-50 text-amber-950"
                }`}
              >
                <div>{verifyMessage}</div>
                {!verifySuccess && checkedHosts.length > 0 && (
                  <div className="mt-1.5 font-mono text-[11px] text-amber-900/90">
                    Checked:{" "}
                    {checkedHosts
                      .map((h) => `${h.host} (${h.recordCount} TXT)`)
                      .join(" · ")}
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </section>

      {/* My Claimed & Pending Domains (when signed in) */}
      {authenticated && myClaims.length > 0 && (
        <section className="card w-full min-w-0 !bg-white">
          <h2 className="border-b-2 border-zinc-900 pb-2.5 text-base font-black uppercase tracking-wide text-zinc-900">
            My Claimed &amp; Pending Domains ({myClaims.length})
          </h2>
          <div className="mt-3 space-y-2.5">
            {myClaims.map((claim) => (
              <div
                key={claim.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded border-2 border-zinc-900 bg-[#f6f6ef] p-3"
              >
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-black text-zinc-900 break-all">
                      {claim.hostname}
                    </span>
                    {claim.verified ? (
                      <span className="rounded bg-emerald-700 px-1.5 py-0.5 text-[10px] font-bold uppercase text-white">
                        ✓ Verified Sponsor
                      </span>
                    ) : (
                      <span className="rounded bg-amber-300 px-1.5 py-0.5 text-[10px] font-bold uppercase text-zinc-900">
                        Pending DNS
                      </span>
                    )}
                    <span className="text-xs font-semibold text-emerald-800">
                      Pool: {formatMicroUsdc(claim.poolBalanceMicroUsdc, { subCentMode: "lessThanCent" })}
                    </span>
                  </div>
                  {!claim.verified && (
                    <div className="mt-1 font-mono text-[11px] text-zinc-600 break-all">
                      TXT {claim.txtHost} → {claim.txtValue}
                    </div>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {claim.verified ? (
                    <>
                      <button
                        type="button"
                        onClick={() => openEditorForClaim(claim)}
                        className="rounded border-2 border-zinc-900 bg-amber-200 px-3 py-1.5 text-xs font-bold text-zinc-900 hover:bg-amber-300 cursor-pointer"
                      >
                        Edit Banner &amp; Pin
                      </button>
                      <Link
                        href={`/thread/${encodeURIComponent(claim.domainHostname)}`}
                        className="rounded border-2 border-zinc-900 bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-700"
                      >
                        Fund USDC Pool
                      </Link>
                      <Link
                        href={`/developers?domain=${encodeURIComponent(claim.domainHostname)}`}
                        className="rounded border-2 border-zinc-900 bg-white px-3 py-1.5 text-xs font-bold text-zinc-900 hover:bg-zinc-100"
                      >
                        Get Embed Code
                      </Link>
                    </>
                  ) : (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setDomainInput(claim.hostname);
                          setChallenge({
                            hostname: claim.hostname,
                            domainHostname: claim.domainHostname,
                            txtHost: claim.txtHost,
                            fallbackTxtHost: claim.fallbackTxtHost,
                            txtValue: claim.txtValue,
                            verified: false,
                            isOwner: true,
                            alreadyClaimedByOther: false,
                          });
                        }}
                        className="rounded border border-zinc-900 bg-white px-2.5 py-1.5 text-xs font-bold text-zinc-900 hover:bg-zinc-100 cursor-pointer"
                      >
                        Show TXT
                      </button>
                      <button
                        type="button"
                        disabled={verifying}
                        onClick={() => handleVerifyDns(claim.hostname)}
                        className="rounded border-2 border-zinc-900 bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
                      >
                        Verify DNS
                      </button>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      {/* Sponsor Profile Editor */}
      {editingHost && (
        <section className="card w-full min-w-0 !bg-white border-emerald-700">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-zinc-900 pb-3">
            <div>
              <span className="inline-flex items-center gap-1 rounded bg-emerald-700 px-2 py-0.5 text-[10px] font-bold uppercase text-white">
                ✓ Editing Verified Sponsor
              </span>
              <h2 className="mt-1 font-mono text-base font-black text-zinc-900">
                {editingHost}
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {activeClaimForEditor && (
                <Link
                  href={`/thread/${encodeURIComponent(activeClaimForEditor.domainHostname)}`}
                  className="rounded border border-zinc-900 bg-white px-2.5 py-1 text-xs font-bold text-zinc-900 hover:bg-zinc-100"
                >
                  View Thread ↗
                </Link>
              )}
              <button
                type="button"
                onClick={() => setEditingHost(null)}
                className="rounded border border-zinc-400 bg-white px-2.5 py-1 text-xs font-semibold text-zinc-700 hover:bg-zinc-100 cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>

          <form onSubmit={handleSaveProfile} className="mt-4 space-y-3.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-zinc-700">
                  Brand / Site Name
                </label>
                <input
                  type="text"
                  maxLength={80}
                  value={brandName}
                  onChange={(e) => setBrandName(e.target.value)}
                  placeholder="Acme News"
                  className="mt-1 w-full rounded border-2 border-zinc-900 bg-white px-3 py-2 text-sm text-zinc-900"
                />
              </div>
              <div>
                <label className="block text-xs font-bold uppercase tracking-wider text-zinc-700">
                  CTA Button Label (optional)
                </label>
                <input
                  type="text"
                  maxLength={40}
                  value={ctaLabel}
                  onChange={(e) => setCtaLabel(e.target.value)}
                  placeholder="Subscribe / Visit Site"
                  className="mt-1 w-full rounded border-2 border-zinc-900 bg-white px-3 py-2 text-sm text-zinc-900"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-zinc-700">
                CTA Link URL (https:// only, optional)
              </label>
              <input
                type="url"
                maxLength={300}
                value={ctaUrl}
                onChange={(e) => setCtaUrl(e.target.value)}
                placeholder={`https://${editingHost}`}
                className="mt-1 w-full rounded border-2 border-zinc-900 bg-white px-3 py-2 font-mono text-xs text-zinc-900"
              />
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-zinc-700">
                Sponsor Banner Description (max 280 chars)
              </label>
              <textarea
                rows={2}
                maxLength={280}
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                placeholder="Official discussion thread for our readers. Top 30 upvoted comments share our daily USDC prize pool."
                className="mt-1 w-full rounded border-2 border-zinc-900 bg-white px-3 py-2 text-sm text-zinc-900"
              />
            </div>

            <div>
              <label className="block text-xs font-bold uppercase tracking-wider text-zinc-700">
                Official Pinned Message (max 600 chars, optional)
              </label>
              <textarea
                rows={3}
                maxLength={600}
                value={pinnedNote}
                onChange={(e) => setPinnedNote(e.target.value)}
                placeholder="Pin an official note, AMA announcement, bounty prompt, or community guidelines at the top of your thread."
                className="mt-1 w-full rounded border-2 border-zinc-900 bg-white px-3 py-2 text-sm text-zinc-900"
              />
            </div>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="submit"
                disabled={savingProfile}
                className="rounded border-2 border-zinc-900 bg-zinc-900 px-4 py-2 text-xs font-bold uppercase tracking-wider text-white shadow-[2px_2px_0_0_rgba(0,0,0,0.2)] hover:bg-zinc-800 disabled:opacity-50 cursor-pointer"
              >
                {savingProfile ? "Saving…" : "Save Sponsor Banner"}
              </button>
              {activeClaimForEditor && (
                <Link
                  href={`/thread/${encodeURIComponent(activeClaimForEditor.domainHostname)}`}
                  className="rounded border-2 border-zinc-900 bg-emerald-600 px-4 py-2 text-xs font-bold uppercase tracking-wider text-white hover:bg-emerald-700"
                >
                  Seed / Top Up USDC Pool →
                </Link>
              )}
            </div>

            {profileNotice && (
              <div
                className={`rounded border-2 px-3 py-2 text-xs font-medium ${
                  profileNotice.kind === "ok"
                    ? "border-emerald-700 bg-emerald-50 text-emerald-900"
                    : "border-red-700 bg-red-50 text-red-800"
                }`}
              >
                {profileNotice.text}
              </div>
            )}
          </form>
        </section>
      )}

      {/* Verified Domain Sponsors Directory */}
      <section className="card w-full min-w-0 !bg-white">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-zinc-900 pb-3">
          <div>
            <h2 className="text-base font-black uppercase tracking-wide text-zinc-900">
              Verified Domain Sponsors
            </h2>
            <p className="text-xs text-zinc-600">
              Websites that have verified DNS ownership on Comment Protocol.
            </p>
          </div>
          <span className="rounded border border-zinc-300 bg-zinc-50 px-2.5 py-1 text-xs font-bold text-zinc-700">
            {sponsors.length} verified
          </span>
        </div>

        {loadingList ? (
          <div className="py-8 text-center text-xs text-zinc-500">
            Loading verified sponsors…
          </div>
        ) : listError ? (
          <div className="py-6 text-center space-y-2">
            <p className="text-xs font-semibold text-red-700">{listError}</p>
            <button
              type="button"
              onClick={() => void loadSponsors()}
              className="cursor-pointer rounded border-2 border-zinc-900 bg-white px-3 py-1 text-xs font-bold text-zinc-900 hover:bg-zinc-100"
            >
              Retry
            </button>
          </div>
        ) : sponsors.length === 0 ? (
          <div className="py-8 text-center space-y-2">
            <div className="text-sm font-bold text-zinc-800">
              Be the first verified Domain Sponsor!
            </div>
            <p className="mx-auto max-w-md text-xs text-zinc-600">
              Enter your domain above to generate a DNS TXT record, claim your
              site&apos;s official badge &amp; pinned banner, and seed a USDC prize pool
              for your commenters.
            </p>
          </div>
        ) : (
          <div className="mt-3 grid grid-cols-1 gap-3 md:grid-cols-2">
            {sponsors.map((sp) => (
              <div
                key={sp.id}
                className="flex flex-col justify-between rounded border-2 border-zinc-900 bg-[#f6f6ef] p-3.5"
              >
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-1.5 min-w-0">
                      <span className="rounded bg-emerald-700 px-1.5 py-0.5 text-[10px] font-bold uppercase text-white">
                        ✓ Verified
                      </span>
                      <Link
                        href={`/thread/${encodeURIComponent(sp.domainHostname)}`}
                        className="text-sm font-black text-zinc-900 underline decoration-zinc-400 hover:decoration-zinc-900 break-words"
                      >
                        {sp.brandName || sp.hostname}
                      </Link>
                    </div>
                    <span className="rounded border border-emerald-700/40 bg-emerald-100 px-2 py-0.5 text-xs font-bold text-emerald-900">
                      {formatMicroUsdc(sp.poolBalanceMicroUsdc, { subCentMode: "lessThanCent" })} USDC
                    </span>
                  </div>
                  <div className="mt-0.5 font-mono text-xs text-zinc-500 break-all">
                    {sp.hostname} · {sp.commentCount} comments
                    {sp.dailyPayoutMicroUsdc !== "0" && (
                      <> · {formatMicroUsdc(sp.dailyPayoutMicroUsdc, { subCentMode: "lessThanCent" })}/day</>
                    )}
                  </div>
                  {sp.description && (
                    <p className="mt-2 text-xs leading-relaxed text-zinc-800 break-words">
                      {sp.description}
                    </p>
                  )}
                </div>

                <div className="mt-3 flex flex-wrap items-center gap-2 pt-2 border-t border-zinc-300/80">
                  <Link
                    href={`/thread/${encodeURIComponent(sp.domainHostname)}`}
                    className="rounded border border-zinc-900 bg-zinc-900 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-zinc-800"
                  >
                    Open Thread →
                  </Link>
                  <Link
                    href={`/developers?domain=${encodeURIComponent(sp.domainHostname)}`}
                    className="rounded border border-zinc-900 bg-white px-2.5 py-1 text-[11px] font-bold text-zinc-900 hover:bg-amber-50"
                  >
                    Embed Widget
                  </Link>
                  {sp.ctaLabel && sp.ctaUrl.startsWith("https://") && (
                    <a
                      href={sp.ctaUrl}
                      target="_blank"
                      rel="noopener noreferrer ugc"
                      className="ml-auto text-[11px] font-bold text-emerald-800 underline hover:text-emerald-950"
                    >
                      {sp.ctaLabel} ↗
                    </a>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
