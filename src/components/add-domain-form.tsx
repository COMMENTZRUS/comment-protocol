"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Connection, PublicKey, Transaction } from "@solana/web3.js";
import {
  createAssociatedTokenAccountIdempotentInstruction,
  createTransferInstruction,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { useAppAuth } from "@/components/app-auth-context";
import { PrivyConfigPlaceholder } from "@/components/privy-config-placeholder";
import { getPrivyStatus, PRIVY_SERVER_SECRET_MISSING } from "@/lib/privy-status-client";
import { normalizeHostnameInput } from "@/lib/hostname";
import {
  CANONICAL_ETH_USDC_CONTRACT,
  CANONICAL_SOLANA_USDC_MINT,
  parseUsdcToMicro,
} from "@/lib/format";
import {
  MIN_DOMAIN_MINT_MICRO_USDC,
  splitDomainMintUsdc,
} from "@/lib/domain-mint-payment";
import {
  encodeErc20Transfer,
  ensureEvmChainAndSend,
  getInjectedEvmProvider,
  getInjectedSolanaProvider,
} from "@/lib/wallet-usdc";
import { useCopyFeedback } from "@/lib/clipboard";
import {
  getBrowserSolanaRpcUrl,
  waitForSolanaTxStatus,
} from "@/lib/solana-client-rpc";
import type { PayoutChain } from "@/lib/prize-pools/config";

const PENDING_MINT_STORAGE_KEY = "cp_pending_domain_usdc_mint_v1";
const DEFAULT_MINT_AMOUNT_STR = "100";

type MintConfig = {
  mintUsdc: number;
  solanaTreasury: string;
  solanaFeeAddress?: string;
  ethTreasury: string | null;
  ethFeeAddress?: string;
  solanaUsdcMint: string;
  ethUsdcAddress: string;
  ethChainId: number;
};

function parseMintAmountMicro(raw: string): bigint | null {
  return parseUsdcToMicro(raw, { minMicro: MIN_DOMAIN_MINT_MICRO_USDC });
}

function formatButtonUsdc(raw: string): string {
  const cleaned = raw.trim().replace(/[$,\s]/g, "");
  if (!/^\d+(\.\d{1,6})?$/.test(cleaned)) return "0";
  const num = Number(cleaned);
  if (!Number.isFinite(num) || num <= 0) return "0";
  return Number.isInteger(num) ? num.toLocaleString("en-US") : cleaned;
}

/**
 * Builds an atomic Solana SPL USDC mint transaction for any custom USDC amount:
 * - When the Privy Server Wallet prize reserve (`solanaTreasury`) and the 3.5% protocol revenue
 *   wallet (`solanaFeeAddress`) differ, sends 96.5% to the Privy reserve + 3.5% to the
 *   protocol revenue Privy Server Wallet in a single atomic transaction.
 * - When both addresses are identical, sends a single transfer for the full amount.
 */
function buildSolanaDomainMintTx(
  fromPk: PublicKey,
  mintPk: PublicKey,
  cfg: MintConfig,
  totalMicroUsdc: bigint
): Transaction {
  const fromAta = getAssociatedTokenAddressSync(mintPk, fromPk, false);
  const reservePk = new PublicKey(cfg.solanaTreasury);
  const reserveAta = getAssociatedTokenAddressSync(mintPk, reservePk, true);
  const feeAddr = cfg.solanaFeeAddress?.trim();

  const tx = new Transaction();
  if (feeAddr && feeAddr !== cfg.solanaTreasury) {
    const { poolSeedMicroUsdc, protocolFeeMicroUsdc } =
      splitDomainMintUsdc(totalMicroUsdc);
    const feePk = new PublicKey(feeAddr);
    const feeAta = getAssociatedTokenAddressSync(mintPk, feePk, true);
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(fromPk, reserveAta, reservePk, mintPk),
      createTransferInstruction(fromAta, reserveAta, fromPk, poolSeedMicroUsdc),
      createAssociatedTokenAccountIdempotentInstruction(fromPk, feeAta, feePk, mintPk),
      createTransferInstruction(fromAta, feeAta, fromPk, protocolFeeMicroUsdc)
    );
  } else {
    tx.add(
      createAssociatedTokenAccountIdempotentInstruction(fromPk, reserveAta, reservePk, mintPk),
      createTransferInstruction(fromAta, reserveAta, fromPk, totalMicroUsdc)
    );
  }
  return tx;
}

type PendingMint = {
  hostname: string;
  paymentSignature: string;
  paymentChain: PayoutChain;
  createdAt: number;
};

function loadPendingMint(): PendingMint | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(PENDING_MINT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingMint>;
    if (
      typeof parsed.hostname === "string" &&
      typeof parsed.paymentSignature === "string" &&
      (parsed.paymentChain === "solana" || parsed.paymentChain === "ethereum") &&
      parsed.hostname &&
      parsed.paymentSignature
    ) {
      const ageMs = Date.now() - (typeof parsed.createdAt === "number" ? parsed.createdAt : 0);
      if (ageMs < 60 * 60 * 1000) {
        return {
          hostname: parsed.hostname,
          paymentSignature: parsed.paymentSignature,
          paymentChain: parsed.paymentChain,
          createdAt: parsed.createdAt ?? Date.now(),
        };
      }
      window.localStorage.removeItem(PENDING_MINT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage read errors
  }
  return null;
}

function savePendingMint(mint: PendingMint | null) {
  if (typeof window === "undefined") return;
  try {
    if (mint) {
      window.localStorage.setItem(PENDING_MINT_STORAGE_KEY, JSON.stringify(mint));
    } else {
      window.localStorage.removeItem(PENDING_MINT_STORAGE_KEY);
    }
  } catch {
    // Ignore storage write errors
  }
}

export function AddDomainForm({ initialDomain = "" }: { initialDomain?: string } = {}) {
  const {
    ready,
    authenticated,
    login,
    getAccessToken,
    privyClientConfigured,
    solanaWalletAddress,
    isExternalSolanaWallet,
    ethWalletAddress,
    sendPrivySolanaTransaction,
    sendPrivyEthTransaction,
  } = useAppAuth();
  const router = useRouter();

  const [host, setHost] = useState(initialDomain);
  const [amountInput, setAmountInput] = useState(DEFAULT_MINT_AMOUNT_STR);
  const [payChain, setPayChain] = useState<PayoutChain>("solana");
  const [mintConfig, setMintConfig] = useState<MintConfig | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  // Saved in-progress / paid tx for safe zero-cost retry
  const [pendingMint, setPendingMint] = useState<PendingMint | null>(null);
  const { copiedKey, copyText } = useCopyFeedback(1800);

  // Optional manual tx hash verification drawer
  const [showManualSig, setShowManualSig] = useState(false);
  const [manualSig, setManualSig] = useState("");
  const [confirmPermanent, setConfirmPermanent] = useState(false);

  const previewHost = normalizeHostnameInput(host);

  useEffect(() => {
    const saved = loadPendingMint();
    if (saved) {
      setPendingMint(saved);
      setHost((cur) => cur || saved.hostname);
      setPayChain(saved.paymentChain);
    }
    if (typeof window !== "undefined") {
      const domainParam = new URLSearchParams(window.location.search)
        .get("domain")
        ?.trim();
      if (domainParam) {
        const cleaned = normalizeHostnameInput(domainParam) ?? domainParam;
        setHost((cur) => cur || cleaned);
        const section = document.getElementById("add-domain");
        if (section) {
          section.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      }
    }
  }, []);

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const res = await fetch("/api/domains?config=1", { cache: "no-store" });
        if (!res.ok || !active) return;
        const cfg = (await res.json()) as MintConfig;
        setMintConfig(cfg);
      } catch {
        // Will also be returned from pre-flight ?check=
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  if (!privyClientConfigured) {
    return (
      <PrivyConfigPlaceholder
        title="Add domain requires sign-in"
        description="Privy auth is not configured, so new domains cannot be registered from the UI."
      />
    );
  }

  async function submitRegistration(
    normalizedHost: string,
    paymentSignature: string,
    paymentChain: PayoutChain
  ): Promise<boolean> {
    setStatusMsg("3/3 Verifying USDC payment & seeding domain prize pool…");
    const token = await getAccessToken();
    if (!token) {
      setMsg("Could not read session. Sign in and click Retry Registration below.");
      return false;
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      const res = await fetch("/api/domains", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          hostname: normalizedHost,
          paymentSignature,
          paymentChain,
        }),
      });
      const j = (await res.json().catch(() => null)) as {
        error?: string;
        code?: string;
        hostname?: string;
      } | null;

      if (res.status === 202 && attempt < 4) {
        setStatusMsg(
          `3/3 Waiting for ${
            paymentChain === "ethereum" ? "Ethereum" : "Solana"
          } confirmation index (${attempt + 1}/4)…`
        );
        await new Promise((r) => setTimeout(r, 4_000));
        continue;
      }

      if (!res.ok) {
        if (res.status === 401 && authenticated) {
          const st = await getPrivyStatus();
          if (st && !st.serverSecretConfigured) {
            setMsg(
              process.env.NODE_ENV !== "production"
                ? PRIVY_SERVER_SECRET_MISSING
                : "Authentication is temporarily unavailable. Please try again shortly."
            );
            return false;
          }
        }
        setMsg(j?.error ?? "Could not add domain.");
        return false;
      }

      savePendingMint(null);
      setPendingMint(null);
      setHost("");
      setConfirmPermanent(false);
      setManualSig("");
      setShowManualSig(false);
      setStatusMsg(null);
      router.refresh();
      if (j?.hostname) {
        router.push(`/thread/${encodeURIComponent(j.hostname)}`);
      }
      return true;
    }

    setMsg(
      "Transaction is still confirming — wait a few seconds and click Retry Registration below (0 USDC)."
    );
    return false;
  }

  async function chargeUsdcMint(
    normalizedHost: string,
    chain: PayoutChain,
    cfg: MintConfig,
    amountMicroUsdc: bigint,
    displayAmount: string
  ): Promise<string | null> {
    if (typeof window === "undefined") return null;

    try {
      if (chain === "solana") {
        if (cfg.solanaUsdcMint !== CANONICAL_SOLANA_USDC_MINT) {
          throw new Error("Unexpected Solana USDC mint configuration.");
        }
        const connection = new Connection(getBrowserSolanaRpcUrl(), "confirmed");
        const mintPk = new PublicKey(CANONICAL_SOLANA_USDC_MINT);

        const injectedSol = getInjectedSolanaProvider();

        let signature: string;
        if (sendPrivySolanaTransaction && solanaWalletAddress && isExternalSolanaWallet) {
          setStatusMsg(`1/3 Approve $${displayAmount} USDC transfer in your Solana wallet…`);
          const fromPk = new PublicKey(solanaWalletAddress);
          const tx = buildSolanaDomainMintTx(fromPk, mintPk, cfg, amountMicroUsdc);
          const { blockhash } = await connection.getLatestBlockhash("confirmed");
          tx.recentBlockhash = blockhash;
          tx.feePayer = fromPk;
          signature = await sendPrivySolanaTransaction(tx, connection);
        } else if (injectedSol) {
          setStatusMsg(`1/3 Approve $${displayAmount} USDC transfer in your Phantom / Solana wallet…`);
          const connected = injectedSol.publicKey
            ? { publicKey: injectedSol.publicKey }
            : await injectedSol.connect();
          const pkStr =
            connected.publicKey?.toBase58() ?? injectedSol.publicKey?.toBase58();
          if (!pkStr) throw new Error("Could not read Solana wallet address.");
          const fromPk = new PublicKey(pkStr);
          const tx = buildSolanaDomainMintTx(fromPk, mintPk, cfg, amountMicroUsdc);
          const { blockhash } = await connection.getLatestBlockhash("confirmed");
          tx.recentBlockhash = blockhash;
          tx.feePayer = fromPk;
          const sent = await injectedSol.signAndSendTransaction(tx);
          signature = typeof sent === "string" ? sent : sent.signature;
        } else if (sendPrivySolanaTransaction && solanaWalletAddress) {
          setStatusMsg(`1/3 Approve $${displayAmount} USDC transfer in your Privy Solana wallet…`);
          const fromPk = new PublicKey(solanaWalletAddress);
          const tx = buildSolanaDomainMintTx(fromPk, mintPk, cfg, amountMicroUsdc);
          const { blockhash } = await connection.getLatestBlockhash("confirmed");
          tx.recentBlockhash = blockhash;
          tx.feePayer = fromPk;
          signature = await sendPrivySolanaTransaction(tx, connection);
        } else {
          setMsg(
            `Connect a Solana wallet (Phantom/Solflare or Privy) to pay $${displayAmount} USDC on Solana, or switch to USDC (Ethereum).`
          );
          return null;
        }

        const saved: PendingMint = {
          hostname: normalizedHost,
          paymentSignature: signature,
          paymentChain: "solana",
          createdAt: Date.now(),
        };
        setPendingMint(saved);
        savePendingMint(saved);

        setStatusMsg(`2/3 $${displayAmount} USDC sent! Waiting for Solana confirmation…`);
        await waitForSolanaTxStatus(connection, signature, "confirmed", 60_000);
        return signature;
      } else {
        // Ethereum USDC (ERC-20)
        if (!cfg.ethTreasury) {
          setMsg(
            process.env.NODE_ENV !== "production"
              ? "Ethereum USDC treasury address is not configured yet. Switch to USDC (Solana) or set NEXT_PUBLIC_ETH_PRIZE_TREASURY_ADDRESS."
              : "Ethereum USDC minting is temporarily unavailable. Please switch to USDC (Solana)."
          );
          return null;
        }
        if (cfg.ethUsdcAddress.toLowerCase() !== CANONICAL_ETH_USDC_CONTRACT) {
          throw new Error("Unexpected Ethereum USDC contract configuration.");
        }

        const callData = encodeErc20Transfer(cfg.ethTreasury, amountMicroUsdc);
        const targetChainId = cfg.ethChainId || 1;

        setStatusMsg(`1/3 Approve $${displayAmount} USDC transfer in your Ethereum wallet…`);
        let txHash: string;
        if (sendPrivyEthTransaction && ethWalletAddress) {
          txHash = await sendPrivyEthTransaction({
            to: CANONICAL_ETH_USDC_CONTRACT as `0x${string}`,
            data: callData,
            chainId: targetChainId,
          });
        } else {
          const ethProvider = getInjectedEvmProvider();
          if (!ethProvider) {
            setMsg(
              `Connect an Ethereum wallet (Phantom ETH, MetaMask, or Privy) to pay $${displayAmount} USDC on Ethereum.`
            );
            return null;
          }
          const accounts = (await ethProvider.request({
            method: "eth_requestAccounts",
          })) as string[];
          const from = accounts?.[0];
          if (!from) throw new Error("No Ethereum account connected.");

          txHash = await ensureEvmChainAndSend(ethProvider, {
            targetChainId,
            from,
            to: CANONICAL_ETH_USDC_CONTRACT,
            data: callData,
          });
        }

        const normalizedHash = txHash.trim().toLowerCase();
        const saved: PendingMint = {
          hostname: normalizedHost,
          paymentSignature: normalizedHash,
          paymentChain: "ethereum",
          createdAt: Date.now(),
        };
        setPendingMint(saved);
        savePendingMint(saved);

        setStatusMsg(`2/3 $${displayAmount} USDC sent! Waiting for Ethereum confirmation (~15s)…`);
        await new Promise((r) => setTimeout(r, 12_000));
        return normalizedHash;
      }
    } catch (e) {
      const m = e instanceof Error ? e.message : "Payment cancelled or failed.";
      setMsg(m);
      return null;
    }
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    setStatusMsg(null);

    if (!authenticated) {
      void login();
      return;
    }

    const normalized = normalizeHostnameInput(host);
    if (!normalized) {
      setMsg("Enter a valid domain hostname (e.g. example.com).");
      return;
    }

    if (pendingMint && pendingMint.hostname === normalized) {
      setPending(true);
      try {
        await submitRegistration(
          pendingMint.hostname,
          pendingMint.paymentSignature,
          pendingMint.paymentChain
        );
      } finally {
        setPending(false);
        setStatusMsg(null);
      }
      return;
    }

    setPending(true);
    try {
      setStatusMsg("Checking domain availability…");
      const token = await getAccessToken();
      if (!token) {
        setMsg("Could not read your session — please sign in again.");
        return;
      }
      const checkRes = await fetch(
        `/api/domains?check=${encodeURIComponent(normalized)}`,
        { cache: "no-store" }
      );
      let activeCfg = mintConfig;
      if (checkRes.ok) {
        const checkJson = (await checkRes.json().catch(() => null)) as {
          valid?: boolean;
          exists?: boolean;
          error?: string;
          config?: MintConfig;
        } | null;
        if (checkJson?.config) {
          activeCfg = checkJson.config;
          setMintConfig(checkJson.config);
        }
        if (checkJson && !checkJson.valid) {
          setMsg(checkJson.error || "Invalid hostname.");
          return;
        }
        if (checkJson?.exists) {
          setMsg(
            `${normalized} already exists! Open /thread/${normalized} to join or donate USDC to its prize pool.`
          );
          return;
        }
      }

      if (!activeCfg) {
        setMsg("Could not load USDC mint treasury config. Please refresh and try again.");
        return;
      }

      const amountMicroUsdc = parseMintAmountMicro(amountInput);
      if (!amountMicroUsdc) {
        setMsg("Enter a valid USDC amount (minimum $0.01).");
        return;
      }
      const displayAmount = formatButtonUsdc(amountInput);

      const paymentSignature = await chargeUsdcMint(
        normalized,
        payChain,
        activeCfg,
        amountMicroUsdc,
        displayAmount
      );
      if (!paymentSignature) {
        return;
      }

      await submitRegistration(normalized, paymentSignature, payChain);
    } finally {
      setPending(false);
      setStatusMsg(null);
    }
  }

  async function handleRetrySavedMint() {
    if (!pendingMint || pending) return;
    setMsg(null);
    setPending(true);
    try {
      await submitRegistration(
        pendingMint.hostname,
        pendingMint.paymentSignature,
        pendingMint.paymentChain
      );
    } finally {
      setPending(false);
      setStatusMsg(null);
    }
  }

  async function handleManualVerifySubmit() {
    setMsg(null);
    const normalized = normalizeHostnameInput(host);
    const sig = manualSig.trim();
    if (!normalized) {
      setMsg("Enter the domain hostname above first.");
      return;
    }
    if (!sig) {
      setMsg(
        payChain === "ethereum"
          ? "Paste the confirmed Ethereum 0x tx hash for your USDC deposit."
          : "Paste the confirmed Solana tx signature for your USDC deposit."
      );
      return;
    }
    const chain: PayoutChain = sig.startsWith("0x") ? "ethereum" : payChain;
    const saved: PendingMint = {
      hostname: normalized,
      paymentSignature: chain === "ethereum" ? sig.toLowerCase() : sig,
      paymentChain: chain,
      createdAt: Date.now(),
    };
    setPendingMint(saved);
    savePendingMint(saved);

    setPending(true);
    try {
      await submitRegistration(normalized, saved.paymentSignature, chain);
    } finally {
      setPending(false);
      setStatusMsg(null);
    }
  }

  const explorerUrl = pendingMint
    ? pendingMint.paymentChain === "ethereum"
      ? `https://etherscan.io/tx/${encodeURIComponent(pendingMint.paymentSignature)}`
      : `https://solscan.io/tx/${encodeURIComponent(pendingMint.paymentSignature)}`
    : null;

  return (
    <section id="add-domain" className="space-y-2">
      <div className="card add-domain-card-compact">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="info-text font-semibold text-zinc-900 add-domain-title-inline">
            Start a Discussion: Add a Prize Pool to any Domain
          </p>
          <div className="inline-flex overflow-hidden rounded border-2 border-zinc-900 text-xs">
            <button
              type="button"
              onClick={() => {
                setPayChain("solana");
                setMsg(null);
              }}
              className={`cursor-pointer px-2.5 py-1 font-bold ${
                payChain === "solana"
                  ? "bg-zinc-900 text-white"
                  : "bg-white text-zinc-800 hover:bg-zinc-100"
              }`}
            >
              USDC (Solana)
            </button>
            <button
              type="button"
              onClick={() => {
                setPayChain("ethereum");
                setMsg(null);
              }}
              className={`cursor-pointer px-2.5 py-1 font-bold ${
                payChain === "ethereum"
                  ? "bg-zinc-900 text-white"
                  : "bg-white text-zinc-800 hover:bg-zinc-100"
              }`}
            >
              USDC (Ethereum)
            </button>
          </div>
        </div>

        <p className="info-text-secondary !mt-2 !text-zinc-600">
          Fund a domain prize pool in USDC (3.5% protocol fee).
        </p>

        <form
          onSubmit={onSubmit}
          className="mt-4 flex flex-col gap-2.5 sm:flex-row sm:flex-wrap sm:items-end lg:flex-nowrap"
        >
          <label className="min-w-0 flex-1 text-xs font-bold uppercase tracking-wide text-zinc-500 sm:min-w-[14rem]">
            Domain / hostname
            <input
              value={host}
              onChange={(e) => {
                setHost(e.target.value);
                setConfirmPermanent(false);
              }}
              className="cp-input"
              placeholder="example.com"
            />
          </label>
          <label className="w-full shrink-0 text-xs font-bold uppercase tracking-wide text-zinc-500 sm:w-32">
            Amount (USDC)
            <input
              type="text"
              inputMode="decimal"
              value={amountInput}
              onChange={(e) => setAmountInput(e.target.value)}
              className="cp-input font-mono"
              placeholder="100"
            />
          </label>
          <button
            type="submit"
            disabled={
              pending ||
              !ready ||
              (authenticated &&
                (!previewHost || !parseMintAmountMicro(amountInput) || !confirmPermanent))
            }
            className="cta cta-inline whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-50"
          >
            {!authenticated
              ? "mint a thread"
              : pending
                ? "Processing…"
                : `mint ($${formatButtonUsdc(amountInput)} ${payChain === "ethereum" ? "USDC-ETH" : "USDC-SOL"})`}
          </button>
        </form>

        {authenticated && previewHost && (
          <div className="mt-2.5 rounded border border-amber-400 bg-amber-50 px-3 py-2 text-xs text-amber-950">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-bold">
                🔒 Permanent, permissionless on-chain vault for <code>{previewHost}</code>
              </span>
              <a
                href={`https://${encodeURIComponent(previewHost)}`}
                target="_blank"
                rel="noopener noreferrer"
                className="font-bold text-blue-700 underline hover:text-blue-900"
              >
                Open https://{previewHost} ↗
              </a>
            </div>
            <label className="mt-1.5 flex cursor-pointer items-start gap-2 text-[11px] leading-snug text-amber-900">
              <input
                type="checkbox"
                checked={confirmPermanent}
                onChange={(e) => setConfirmPermanent(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 shrink-0 accent-zinc-900"
              />
              <span>
                I verified <strong>{previewHost}</strong> is live and active, and understand on-chain
                prize pool vaults are permanent, non-transferable, and non-refundable once funded.
              </span>
            </label>
          </div>
        )}

        {statusMsg ? (
          <p className="mt-2 text-xs font-semibold text-blue-700">{statusMsg}</p>
        ) : null}
        {msg ? <p className="mt-2 text-sm font-semibold text-red-600">{msg}</p> : null}

        {/* Saved Paid Tx Recovery Panel (prevents double-charging USDC) */}
        {pendingMint && (
          <div className="mt-3 space-y-2 rounded border-2 border-emerald-700 bg-emerald-50 p-3 text-xs text-zinc-900">
            <p className="font-bold text-emerald-900">
              Saved USDC ({pendingMint.paymentChain === "ethereum" ? "ETH" : "SOL"}) Payment for{" "}
              <code>{pendingMint.hostname}</code>
            </p>
            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
              <span className="break-all rounded border border-emerald-200 bg-white px-1.5 py-0.5">
                {pendingMint.paymentSignature}
              </span>
              <button
                type="button"
                onClick={() => void copyText("pendingSig", pendingMint.paymentSignature)}
                className="cursor-pointer rounded border border-zinc-400 bg-white px-2 py-0.5 text-[10px] font-bold hover:bg-zinc-100"
              >
                {copiedKey === "pendingSig" ? "Copied" : "Copy"}
              </button>
              {explorerUrl && (
                <a
                  href={explorerUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="font-sans text-[11px] font-semibold text-blue-700 underline"
                >
                  {pendingMint.paymentChain === "ethereum"
                    ? "View on Etherscan ↗"
                    : "View on Solscan ↗"}
                </a>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={pending}
                onClick={() => void handleRetrySavedMint()}
                className="cursor-pointer border-2 border-zinc-900 bg-emerald-600 px-3 py-1 text-xs font-black text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {pending ? "Verifying…" : "Retry Registration (Already Paid — 0 USDC)"}
              </button>
              <button
                type="button"
                disabled={pending}
                onClick={() => {
                  savePendingMint(null);
                  setPendingMint(null);
                }}
                className="cursor-pointer rounded border border-zinc-400 bg-white px-2.5 py-1 text-[11px] font-semibold text-zinc-700 hover:bg-zinc-100"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* Collapsible manual tx verification */}
        {authenticated && (
          <div className="mt-2">
            <button
              type="button"
              onClick={() => setShowManualSig((v) => !v)}
              className="cursor-pointer text-[11px] text-zinc-500 underline hover:text-zinc-800"
            >
              {showManualSig
                ? "Hide manual tx verification"
                : "Already sent USDC? Paste tx hash / signature to finish minting"}
            </button>
            {showManualSig && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={manualSig}
                  onChange={(e) => setManualSig(e.target.value)}
                  placeholder={
                    payChain === "ethereum"
                      ? "Paste confirmed Ethereum 0x tx hash…"
                      : "Paste confirmed Solana signature…"
                  }
                  className="min-w-0 w-full flex-1 rounded border border-zinc-400 bg-white px-2 py-1 font-mono text-[11px] text-zinc-900 sm:min-w-[220px]"
                />
                <button
                  type="button"
                  disabled={pending || !manualSig.trim()}
                  onClick={() => void handleManualVerifySubmit()}
                  className="cursor-pointer rounded border-2 border-zinc-900 bg-white px-3 py-1 text-[11px] font-bold text-zinc-900 hover:bg-zinc-100 disabled:opacity-50"
                >
                  Verify &amp; Register
                </button>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
