"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { useAppAuth } from "@/components/app-auth-context";
import type { PayoutChain } from "@/lib/prize-pools/config";
import {
  CANONICAL_ETH_USDC_CONTRACT,
  CANONICAL_SOLANA_USDC_MINT,
  formatMicroUsdc,
  formatMicroUsdcInput,
  isValidEthAddress,
  parseUsdcToMicro,
  shortAddr,
  topicHref,
} from "@/lib/format";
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

type WalletBucket = "comment_earnings" | "reputation" | "tip_jar";
type FundableWallet = "reputation" | "tip_jar";

type PoolBreakdownRow = {
  poolId: string;
  topicType: string;
  topicKey: string;
  label: string;
  accruedMicroUsdc: string;
  claimedMicroUsdc: string;
};

type LedgerEntry = {
  id: string;
  wallet: string;
  kind: string;
  amountMicroUsdc: string;
  chain: string | null;
  txHash: string | null;
  note: string | null;
  createdAt: string;
};

type WithdrawalEntry = {
  id: string;
  amountMicroUsdc: string;
  chain: string;
  destinationAddress: string;
  status: string;
  payoutTxHash: string | null;
  createdAt: string;
};

type WalletsMePayload = {
  username: string | null;
  walletAddress: string | null;
  ethWalletAddress: string | null;
  preferredPayoutChain: string;
  commentEarningsMicroUsdc: string;
  reputationMicroUsdc: string;
  tipJarMicroUsdc: string;
  tipDestination: WalletBucket;
  prizePools: {
    accruedMicroUsdc: string;
    claimedMicroUsdc: string;
    pools: PoolBreakdownRow[];
  };
  config: {
    solanaTreasury: string | null;
    ethereumTreasury: string | null;
    solanaUsdcMint: string;
    ethereumUsdcContract: string;
    ethChainId: number;
  };
  ledger: LedgerEntry[];
  withdrawals: WithdrawalEntry[];
};

export function UsdcWalletsPanel() {
  const {
    authenticated,
    login,
    getAccessToken,
    solanaWalletAddress,
    isExternalSolanaWallet,
    ethWalletAddress,
    sendPrivySolanaTransaction,
    sendPrivyEthTransaction,
  } = useAppAuth();

  const [data, setData] = useState<WalletsMePayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Tip destination state
  const [savingDest, setSavingDest] = useState(false);
  const [destSavedMsg, setDestSavedMsg] = useState<string | null>(null);
  const [destError, setDestError] = useState<string | null>(null);

  // Active drawer under the 3 wallet cards: "none" | "collect" | "withdraw" | "reputation" | "tip_jar"
  const [activePanel, setActivePanel] = useState<
    "none" | "collect" | "withdraw" | FundableWallet
  >("none");

  // Collect prize pool rewards state (Comment Earnings card -> Collect button)
  const [collectChain, setCollectChain] = useState<PayoutChain>("solana");
  const [collectSolAddr, setCollectSolAddr] = useState("");
  const [collectEthAddr, setCollectEthAddr] = useState("");
  const solPrefilledRef = useRef(false);
  const ethPrefilledRef = useRef(false);
  const [collectBusy, setCollectBusy] = useState(false);
  const [collectMsg, setCollectMsg] = useState<string | null>(null);
  const [collectErr, setCollectErr] = useState<string | null>(null);

  // Withdraw Comment Earnings state
  const [withdrawAmount, setWithdrawAmount] = useState("");
  const [withdrawChain, setWithdrawChain] = useState<PayoutChain>("solana");
  const [withdrawAddress, setWithdrawAddress] = useState("");
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  const [withdrawError, setWithdrawError] = useState<string | null>(null);
  const [withdrawSuccess, setWithdrawSuccess] = useState<string | null>(null);

  // Fund Reputation / Tip Jar state
  const [fundAmount, setFundAmount] = useState("10");
  const [fundChain, setFundChain] = useState<PayoutChain>("solana");
  const [manualTxHash, setManualTxHash] = useState("");
  const [fundBusy, setFundBusy] = useState(false);
  const [fundStatus, setFundStatus] = useState<string | null>(null);
  const [fundError, setFundError] = useState<string | null>(null);
  const { copiedKey, copyText } = useCopyFeedback(1800);

  // Collapsible wallet history
  const [showHistory, setShowHistory] = useState(false);

  const loadWallets = useCallback(async () => {
    if (!authenticated) {
      setLoading(false);
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const token = await getAccessToken();
      if (!token) {
        setLoading(false);
        return;
      }
      const res = await fetch("/api/wallets/me", {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => null)) as { error?: string } | null;
        setLoadError(err?.error || `Unable to load USDC wallets (${res.status})`);
        return;
      }
      const payload = (await res.json()) as WalletsMePayload;
      setData(payload);

      const pref: PayoutChain =
        payload.preferredPayoutChain === "ethereum" ? "ethereum" : "solana";
      setCollectChain(pref);
      if (!solPrefilledRef.current) {
        const initialSol = payload.walletAddress || solanaWalletAddress || "";
        if (initialSol) {
          solPrefilledRef.current = true;
          setCollectSolAddr((prev) => prev || initialSol);
        }
      }
      if (!ethPrefilledRef.current) {
        const initialEth = payload.ethWalletAddress || ethWalletAddress || "";
        if (initialEth) {
          ethPrefilledRef.current = true;
          setCollectEthAddr((prev) => prev || initialEth);
        }
      }
      setWithdrawChain(pref);
      setWithdrawAddress((prev) =>
        prev ||
        (pref === "ethereum"
          ? payload.ethWalletAddress || ethWalletAddress || ""
          : payload.walletAddress || solanaWalletAddress || "")
      );
    } catch {
      setLoadError("Network error loading USDC wallets.");
    } finally {
      setLoading(false);
    }
  }, [authenticated, getAccessToken, solanaWalletAddress, ethWalletAddress]);

  useEffect(() => {
    void loadWallets();
  }, [loadWallets]);

  // Open Collect panel automatically when arriving via /profile#collect
  useEffect(() => {
    if (typeof window !== "undefined" && window.location.hash === "#collect") {
      setActivePanel("collect");
    }
  }, []);

  // Prefill connected Privy wallets once on initial hydration (never snap back when user clears input)
  useEffect(() => {
    if (solanaWalletAddress && !solPrefilledRef.current) {
      solPrefilledRef.current = true;
      setCollectSolAddr((prev) => prev || solanaWalletAddress);
    }
    if (ethWalletAddress && !ethPrefilledRef.current) {
      ethPrefilledRef.current = true;
      setCollectEthAddr((prev) => prev || ethWalletAddress);
    }
  }, [solanaWalletAddress, ethWalletAddress]);

  async function handleTipDestinationChange(next: WalletBucket) {
    setSavingDest(true);
    setDestSavedMsg(null);
    setDestError(null);
    try {
      const token = await getAccessToken();
      if (!token) {
        login();
        return;
      }
      const res = await fetch("/api/wallets/me/tip-destination", {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ tipDestination: next }),
      });
      if (res.ok) {
        setData((prev) => (prev ? { ...prev, tipDestination: next } : prev));
        setDestSavedMsg("Saved");
        setTimeout(() => setDestSavedMsg(null), 2000);
      } else {
        const j = (await res.json().catch(() => null)) as { error?: string } | null;
        setDestError(j?.error || `Could not save tip destination (${res.status})`);
      }
    } catch {
      setDestError("Network error saving tip destination.");
    } finally {
      setSavingDest(false);
    }
  }

  async function handleSavePayoutPref() {
    setCollectErr(null);
    setCollectMsg(null);
    setCollectBusy(true);
    try {
      const token = await getAccessToken();
      if (!token) throw new Error("Sign in required.");
      const res = await fetch("/api/me/payout-preference", {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          preferredPayoutChain: collectChain,
          walletAddress: collectSolAddr.trim() || undefined,
          ethWalletAddress: collectEthAddr.trim() || undefined,
        }),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(j.error || "Failed to save payout preference.");
      setCollectMsg(
        `Saved! Future daily payouts & claims default to ${
          collectChain === "ethereum" ? "USDC (Ethereum)" : "USDC (Solana)"
        }.`
      );
      await loadWallets();
    } catch (err) {
      setCollectErr(err instanceof Error ? err.message : "Failed to save preference.");
    } finally {
      setCollectBusy(false);
    }
  }

  async function handleCollectRewards(poolId?: string) {
    setCollectErr(null);
    setCollectMsg(null);
    const dest = collectChain === "ethereum" ? collectEthAddr.trim() : collectSolAddr.trim();
    if (!dest) {
      setCollectErr(
        collectChain === "ethereum"
          ? "Enter or connect your Ethereum 0x... address first."
          : "Enter or connect your Solana wallet address first."
      );
      return;
    }
    setCollectBusy(true);
    try {
      const token = await getAccessToken();
      if (!token) throw new Error("Sign in required.");

      // When claiming on Solana and the on-chain Multi-Splitter is active, prefer trustless
      // self-claim directly from the user's domain `splitter_vault` PDAs via their Solana wallet.
      if (collectChain === "solana" && !poolId && typeof window !== "undefined") {
        const prepRes = await fetch(
          `/api/pools/claim/splitter?wallet=${encodeURIComponent(dest)}`,
          {
            headers: { Authorization: `Bearer ${token}` },
            cache: "no-store",
          }
        );
        if (prepRes.ok) {
          const prep = (await prepRes.json().catch(() => null)) as {
            enabled?: boolean;
            serializedTxBase64?: string | null;
            claimablePools?: Array<{ topicType: string; topicKey: string; splitterPda: string }>;
          } | null;
          if (prep?.enabled && prep.serializedTxBase64 && prep.claimablePools?.length) {
            const { Connection, Transaction } = await import("@solana/web3.js");
            const connection = new Connection(getBrowserSolanaRpcUrl(), "confirmed");
            const raw = Uint8Array.from(atob(prep.serializedTxBase64), (c) => c.charCodeAt(0));
            const tx = Transaction.from(raw);
            let sig: string;
            const injectedSol = getInjectedSolanaProvider();
            if (sendPrivySolanaTransaction && solanaWalletAddress === dest && isExternalSolanaWallet) {
              sig = await sendPrivySolanaTransaction(tx, connection);
            } else if (injectedSol) {
              const connected = injectedSol.publicKey
                ? { publicKey: injectedSol.publicKey }
                : await injectedSol.connect();
              const injectedPk =
                connected?.publicKey?.toBase58?.() ??
                connected?.publicKey?.toString?.() ??
                injectedSol.publicKey?.toBase58?.() ??
                injectedSol.publicKey?.toString?.() ??
                null;
              if (injectedPk === dest) {
                const sent = await injectedSol.signAndSendTransaction(tx);
                sig = typeof sent === "string" ? sent : sent.signature;
              } else if (sendPrivySolanaTransaction && solanaWalletAddress === dest) {
                sig = await sendPrivySolanaTransaction(tx, connection);
              } else {
                const sent = await injectedSol.signAndSendTransaction(tx);
                sig = typeof sent === "string" ? sent : sent.signature;
              }
            } else if (sendPrivySolanaTransaction && solanaWalletAddress === dest) {
              sig = await sendPrivySolanaTransaction(tx, connection);
            } else {
              throw new Error(
                "Connect your Solana wallet (Phantom or Privy) matching your payout address to withdraw directly from the on-chain splitter vaults."
              );
            }
            await waitForSolanaTxStatus(connection, sig, "confirmed", 60_000);
            const confRes = await fetch("/api/pools/claim/splitter", {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                txSignature: sig,
                walletAddress: dest,
                splitterPdas: prep.claimablePools.map((p) => p.splitterPda),
              }),
            });
            const conf = (await confRes.json().catch(() => ({}))) as {
              error?: string;
              claimedMicroUsdc?: string;
            };
            if (!confRes.ok) {
              throw new Error(conf.error || "On-chain withdraw succeeded, confirmation failed.");
            }
            setCollectMsg(
              `Withdrew ${formatMicroUsdc(conf.claimedMicroUsdc ?? "0")} USDC directly from ${
                prep.claimablePools.length
              } on-chain Solana splitter ${
                prep.claimablePools.length === 1 ? "vault" : "vaults"
              }! Tx: ${sig}`
            );
            await loadWallets();
            return;
          }
        }
      }

      const res = await fetch("/api/pools/claim", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          chain: collectChain,
          destinationAddress: dest,
          ...(poolId ? { poolId } : {}),
        }),
      });
      const j = (await res.json().catch(() => ({}))) as {
        error?: string;
        claimedMicroUsdc?: string;
        txHash?: string;
      };
      if (!res.ok) throw new Error(j.error || "Collect failed.");
      setCollectMsg(
        `Collected ${formatMicroUsdc(j.claimedMicroUsdc ?? "0")} USDC on ${
          collectChain === "ethereum" ? "Ethereum" : "Solana"
        }! Tx: ${j.txHash ?? ""}`
      );
      await loadWallets();
    } catch (err) {
      setCollectErr(err instanceof Error ? err.message : "Collect failed.");
    } finally {
      setCollectBusy(false);
    }
  }

  async function handleWithdraw() {
    if (!data || withdrawBusy) return;
    setWithdrawError(null);
    setWithdrawSuccess(null);

    const availableMicro = BigInt(data.commentEarningsMicroUsdc || "0");
    const amountMicro = parseUsdcToMicro(withdrawAmount, {
      minMicro: BigInt(10_000),
      maxMicro: BigInt("1000000000000"),
    });
    if (!amountMicro) {
      setWithdrawError("Enter a valid USDC amount (minimum $0.01).");
      return;
    }
    if (amountMicro > availableMicro) {
      setWithdrawError("Amount exceeds your withdrawable Comment Earnings balance.");
      return;
    }
    if (!withdrawAddress.trim()) {
      setWithdrawError("Enter your destination USDC wallet address.");
      return;
    }

    setWithdrawBusy(true);
    try {
      const token = await getAccessToken();
      if (!token) {
        login();
        return;
      }
      const res = await fetch("/api/wallets/me/withdraw", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          amountUsdc: Number(amountMicro) / 1_000_000,
          chain: withdrawChain,
          destinationAddress: withdrawAddress.trim(),
        }),
      });
      const payload = (await res.json().catch(() => null)) as {
        error?: string;
        withdrawal?: { status?: string; payoutTxHash?: string | null };
      } | null;
      if (!res.ok) {
        throw new Error(payload?.error || `Withdrawal failed (${res.status})`);
      }
      const txShort = payload?.withdrawal?.payoutTxHash
        ? ` (tx ${payload.withdrawal.payoutTxHash.slice(0, 10)}…)`
        : "";
      setWithdrawSuccess(
        `Sent ${formatMicroUsdc(amountMicro)} USDC (${withdrawChain === "ethereum" ? "ETH" : "SOL"}) on-chain${txShort}!`
      );
      setWithdrawAmount("");
      await loadWallets();
    } catch (err) {
      setWithdrawError(err instanceof Error ? err.message : "Withdrawal failed.");
    } finally {
      setWithdrawBusy(false);
    }
  }

  async function verifyCryptoDeposit(
    wallet: FundableWallet,
    chain: PayoutChain,
    txHash: string
  ) {
    const token = await getAccessToken();
    if (!token) {
      login();
      return;
    }
    const res = await fetch("/api/wallets/me/fund/crypto", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ wallet, chain, txHash: txHash.trim() }),
    });
    const payload = (await res.json().catch(() => null)) as {
      creditedMicroUsdc?: string;
      error?: string;
    } | null;
    if (!res.ok) {
      throw new Error(payload?.error || `Verification failed (${res.status})`);
    }
    setFundStatus(
      `Verified & credited ${formatMicroUsdc(payload?.creditedMicroUsdc ?? "0")} USDC to your ${
        wallet === "reputation" ? "Reputation Wallet" : "Tip Jar"
      }!`
    );
    setManualTxHash("");
    await loadWallets();
  }

  async function handleSendUsdcFromWallet() {
    if (
      (activePanel !== "reputation" && activePanel !== "tip_jar") ||
      !data ||
      fundBusy
    ) {
      return;
    }
    const targetWallet: FundableWallet = activePanel;
    setFundError(null);
    setFundStatus(null);

    const amountMicro = parseUsdcToMicro(fundAmount, {
      minMicro: BigInt(10_000),
      maxMicro: BigInt("1000000000000"),
    });
    if (!amountMicro) {
      setFundError("Enter a valid USDC amount (minimum $0.01).");
      return;
    }

    setFundBusy(true);
    try {
      if (fundChain === "solana") {
        const treasury = data.config.solanaTreasury;
        if (!treasury) {
          throw new Error("Solana USDC treasury address is not configured yet.");
        }
        if (data.config.solanaUsdcMint !== CANONICAL_SOLANA_USDC_MINT) {
          throw new Error("Unexpected Solana USDC mint configuration.");
        }
        const { Connection, PublicKey, Transaction } = await import("@solana/web3.js");
        const {
          createAssociatedTokenAccountIdempotentInstruction,
          createTransferInstruction,
          getAssociatedTokenAddressSync,
        } = await import("@solana/spl-token");

        const connection = new Connection(getBrowserSolanaRpcUrl(), "confirmed");
        const toPk = new PublicKey(treasury);
        const mintPk = new PublicKey(CANONICAL_SOLANA_USDC_MINT);
        const injected = getInjectedSolanaProvider();

        const buildFundingTx = async (fromPk: InstanceType<typeof PublicKey>) => {
          const fromAta = getAssociatedTokenAddressSync(mintPk, fromPk, false);
          const toAta = getAssociatedTokenAddressSync(mintPk, toPk, true);
          const tx = new Transaction().add(
            createAssociatedTokenAccountIdempotentInstruction(fromPk, toAta, toPk, mintPk),
            createTransferInstruction(fromAta, toAta, fromPk, amountMicro)
          );
          const { blockhash } = await connection.getLatestBlockhash("confirmed");
          tx.recentBlockhash = blockhash;
          tx.feePayer = fromPk;
          return tx;
        };

        setFundStatus("Approve the USDC transfer in your Solana wallet…");
        let sig: string;
        if (sendPrivySolanaTransaction && solanaWalletAddress && isExternalSolanaWallet) {
          const tx = await buildFundingTx(new PublicKey(solanaWalletAddress));
          sig = await sendPrivySolanaTransaction(tx, connection);
        } else if (injected) {
          const connected = injected.publicKey
            ? { publicKey: injected.publicKey }
            : await injected.connect();
          const senderPubkeyStr =
            connected?.publicKey?.toBase58?.() ??
            connected?.publicKey?.toString?.() ??
            injected.publicKey?.toBase58?.() ??
            injected.publicKey?.toString?.() ??
            null;
          if (!senderPubkeyStr) {
            throw new Error("Could not read Solana wallet address.");
          }
          const tx = await buildFundingTx(new PublicKey(senderPubkeyStr));
          const res = await injected.signAndSendTransaction(tx);
          sig = typeof res === "string" ? res : res.signature;
        } else if (sendPrivySolanaTransaction && solanaWalletAddress) {
          const tx = await buildFundingTx(new PublicKey(solanaWalletAddress));
          sig = await sendPrivySolanaTransaction(tx, connection);
        } else {
          throw new Error(
            "Connect a Solana wallet (Phantom/Solflare or Privy) or send USDC to the treasury address below and paste the signature."
          );
        }

        setManualTxHash(sig);
        setFundStatus("Confirming Solana USDC transfer…");
        await waitForSolanaTxStatus(connection, sig, "confirmed", 60_000);
        await verifyCryptoDeposit(targetWallet, "solana", sig);
      } else {
        const treasury = data.config.ethereumTreasury;
        if (!treasury || !isValidEthAddress(treasury)) {
          throw new Error("Ethereum USDC treasury address is not configured yet.");
        }
        if (
          data.config.ethereumUsdcContract.toLowerCase() !==
          CANONICAL_ETH_USDC_CONTRACT
        ) {
          throw new Error("Unexpected Ethereum USDC contract configuration.");
        }

        const callData = encodeErc20Transfer(treasury, amountMicro);
        const targetChainId = data.config.ethChainId || 1;

        setFundStatus("Approve the USDC transfer in your Ethereum wallet…");
        let txHash: string;
        if (sendPrivyEthTransaction) {
          txHash = await sendPrivyEthTransaction({
            to: CANONICAL_ETH_USDC_CONTRACT as `0x${string}`,
            data: callData,
            chainId: targetChainId,
          });
        } else {
          const ethProvider = getInjectedEvmProvider();
          if (!ethProvider) {
            throw new Error(
              "No Ethereum wallet detected. Send USDC to the address below and paste the 0x tx hash."
            );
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

        setManualTxHash(txHash);
        setFundStatus(
          `Transaction sent (${txHash.slice(0, 14)}…)! Waiting for Ethereum confirmation…`
        );
        let lastVerifyErr: unknown = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          await new Promise((r) => setTimeout(r, 5_000));
          try {
            await verifyCryptoDeposit(targetWallet, "ethereum", txHash);
            lastVerifyErr = null;
            break;
          } catch (verifyErr) {
            lastVerifyErr = verifyErr;
            if (attempt < 2) {
              setFundStatus(
                `Waiting for Ethereum confirmation (${attempt + 2}/3)… tx ${txHash.slice(0, 14)}…`
              );
            }
          }
        }
        if (lastVerifyErr) {
          throw lastVerifyErr;
        }
      }
    } catch (err) {
      setFundError(err instanceof Error ? err.message : "USDC funding failed.");
    } finally {
      setFundBusy(false);
    }
  }

  async function handleManualVerify() {
    if (
      (activePanel !== "reputation" && activePanel !== "tip_jar") ||
      !manualTxHash.trim() ||
      fundBusy
    ) {
      return;
    }
    setFundError(null);
    setFundStatus(null);
    setFundBusy(true);
    try {
      await verifyCryptoDeposit(activePanel, fundChain, manualTxHash);
    } catch (err) {
      setFundError(err instanceof Error ? err.message : "Could not verify transaction.");
    } finally {
      setFundBusy(false);
    }
  }

  if (!authenticated) return null;

  if (loading) {
    return (
      <section className="card">
        <p className="info-text">Loading USDC wallets…</p>
      </section>
    );
  }

  if (loadError || !data) {
    return (
      <section className="card space-y-2">
        <p className="text-sm font-semibold text-red-700">
          {loadError || "Could not load USDC wallets."}
        </p>
        <button
          type="button"
          onClick={() => void loadWallets()}
          className="cursor-pointer border-2 border-zinc-900 bg-white px-3 py-1 text-xs font-bold text-zinc-900 hover:bg-zinc-100"
        >
          Retry
        </button>
      </section>
    );
  }

  const commentEarningsMicro = BigInt(data.commentEarningsMicroUsdc || "0");
  const reputationMicro = BigInt(data.reputationMicroUsdc || "0");
  const tipJarMicro = BigInt(data.tipJarMicroUsdc || "0");
  const prizePoolAccruedMicro = BigInt(data.prizePools.accruedMicroUsdc || "0");
  const prizePoolClaimedMicro = BigInt(data.prizePools.claimedMicroUsdc || "0");

  const activeTreasury =
    fundChain === "solana" ? data.config.solanaTreasury : data.config.ethereumTreasury;

  return (
    <section id="wallets" className="card space-y-4 !bg-[#f0f4f4]">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-black uppercase tracking-wider text-zinc-900">
          USDC Wallets
        </h3>
        <span className="text-xs text-zinc-600">
          Solana &amp; Ethereum USDC · Same 3-wallet model as Top News
        </span>
      </div>

      {/* 3 USDC Wallet Cards */}
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {/* 1. Comment Earnings + Collect Prize Pool Rewards */}
        <div className="flex flex-col justify-between gap-3 rounded border-2 border-zinc-900 bg-white p-3.5 shadow-[3px_3px_0_#18181b]">
          <div>
            <p className="text-xs font-black text-zinc-900">1. Comment Earnings</p>
            <p className="mt-1.5 text-2xl font-black text-emerald-700">
              {formatMicroUsdc(commentEarningsMicro)}{" "}
              <span className="text-xs font-semibold text-zinc-500">USDC</span>
            </p>
            <p className="mt-1 text-xs font-bold text-amber-700">
              + {formatMicroUsdc(prizePoolAccruedMicro)} prize pools claimable
            </p>
            <p className="mt-1 text-[11px] leading-snug text-zinc-600">
              Earned from tips &amp; daily Top-30 prize pools. Collect rewards or withdraw to your USDC wallet.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setCollectErr(null);
                setCollectMsg(null);
                setActivePanel((cur) => (cur === "collect" ? "none" : "collect"));
              }}
              className="cursor-pointer border-2 border-zinc-900 bg-amber-300 px-3 py-1.5 text-xs font-black text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-amber-400"
            >
              💸 {activePanel === "collect" ? "Close Collect" : "Collect"}
              {prizePoolAccruedMicro > BigInt(0) && activePanel !== "collect"
                ? ` (${formatMicroUsdc(prizePoolAccruedMicro)})`
                : ""}
            </button>
            <button
              type="button"
              onClick={() => {
                setWithdrawError(null);
                setWithdrawSuccess(null);
                setActivePanel((cur) => (cur === "withdraw" ? "none" : "withdraw"));
              }}
              className="cursor-pointer border-2 border-zinc-900 bg-white px-2.5 py-1.5 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
            >
              {activePanel === "withdraw" ? "Close Withdraw" : "Withdraw USDC"}
            </button>
          </div>
        </div>

        {/* 2. Reputation Wallet */}
        <div className="flex flex-col justify-between gap-3 rounded border-2 border-zinc-900 bg-white p-3.5 shadow-[3px_3px_0_#18181b]">
          <div>
            <p className="text-xs font-black text-zinc-900">2. Reputation Wallet</p>
            <p className="mt-1.5 text-2xl font-black text-blue-700">
              {formatMicroUsdc(reputationMicro)}{" "}
              <span className="text-xs font-semibold text-zinc-500">USDC</span>
            </p>
            <p className="mt-1 text-[11px] leading-snug text-zinc-600">
              Permanent &amp; non-refundable. Every $1 counts as +1 vote ranking your comments higher.
            </p>
          </div>
          <div>
            <button
              type="button"
              onClick={() => {
                setFundError(null);
                setFundStatus(null);
                setActivePanel((cur) => (cur === "reputation" ? "none" : "reputation"));
              }}
              className="cursor-pointer border-2 border-zinc-900 bg-white px-3 py-1.5 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
            >
              {activePanel === "reputation" ? "Close" : "Fund Reputation"}
            </button>
          </div>
        </div>

        {/* 3. Tip Jar */}
        <div className="flex flex-col justify-between gap-3 rounded border-2 border-zinc-900 bg-white p-3.5 shadow-[3px_3px_0_#18181b]">
          <div>
            <p className="text-xs font-black text-zinc-900">3. Tip Jar</p>
            <p className="mt-1.5 text-2xl font-black text-orange-600">
              {formatMicroUsdc(tipJarMicro)}{" "}
              <span className="text-xs font-semibold text-zinc-500">USDC</span>
            </p>
            <p className="mt-1 text-[11px] leading-snug text-zinc-600">
              For tipping other users in USDC only. Cannot be withdrawn.
            </p>
          </div>
          <div>
            <button
              type="button"
              onClick={() => {
                setFundError(null);
                setFundStatus(null);
                setActivePanel((cur) => (cur === "tip_jar" ? "none" : "tip_jar"));
              }}
              className="cursor-pointer border-2 border-zinc-900 bg-white px-3 py-1.5 text-xs font-bold text-zinc-900 shadow-[2px_2px_0_#18181b] hover:bg-zinc-100"
            >
              {activePanel === "tip_jar" ? "Close" : "Fund Tip Jar"}
            </button>
          </div>
        </div>
      </div>

      {/* Tip Destination Setting */}
      <div className="rounded border-2 border-zinc-900 bg-white p-3 text-xs">
        <p className="mb-2 font-bold text-zinc-900">
          Where should incoming USDC tips be sent?
          {destSavedMsg ? (
            <span className="ml-2 font-normal text-emerald-700">({destSavedMsg})</span>
          ) : null}
          {destError ? (
            <span className="ml-2 font-semibold text-red-700">{destError}</span>
          ) : null}
        </p>
        <div className="flex flex-wrap gap-4 text-[11px] text-zinc-800">
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="radio"
              name="tipDestination"
              disabled={savingDest}
              checked={data.tipDestination === "comment_earnings"}
              onChange={() => void handleTipDestinationChange("comment_earnings")}
            />
            Comment Earnings (withdrawable)
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="radio"
              name="tipDestination"
              disabled={savingDest}
              checked={data.tipDestination === "reputation"}
              onChange={() => void handleTipDestinationChange("reputation")}
            />
            Reputation Wallet (permanent, boosts comments)
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="radio"
              name="tipDestination"
              disabled={savingDest}
              checked={data.tipDestination === "tip_jar"}
              onChange={() => void handleTipDestinationChange("tip_jar")}
            />
            Tip Jar (spendable on tipping others)
          </label>
        </div>
      </div>

      {/* Collect Prize Pool Rewards Drawer (next to Comment Earnings) */}
      {activePanel === "collect" && (
        <div
          id="collect"
          className="space-y-3 rounded border-2 border-zinc-900 bg-amber-50 p-4 text-xs shadow-[3px_3px_0_#18181b]"
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className="text-sm font-black text-zinc-900">
                💸 Collect Prize Pool Earnings (All Pools)
              </p>
              <p className="mt-0.5 text-zinc-700">
                Claimable now:{" "}
                <strong className="text-emerald-700">
                  {formatMicroUsdc(prizePoolAccruedMicro)} USDC
                </strong>
                {prizePoolClaimedMicro > BigInt(0) ? (
                  <span className="ml-2 text-zinc-500">
                    ({formatMicroUsdc(prizePoolClaimedMicro)} already collected)
                  </span>
                ) : null}
              </p>
              <p className="mt-0.5 text-[11px] text-zinc-600">
                Rewards stack across all days &amp; domains. Minimum collect: $1.00 USDC on Solana or $10.00 USDC on Ethereum.
              </p>
            </div>

            <div className="inline-flex overflow-hidden rounded border-2 border-zinc-900">
              <button
                type="button"
                onClick={() => setCollectChain("solana")}
                className={`cursor-pointer px-3 py-1 font-bold ${
                  collectChain === "solana"
                    ? "bg-zinc-900 text-white"
                    : "bg-white text-zinc-900 hover:bg-zinc-100"
                }`}
              >
                Collect USDC (Solana)
              </button>
              <button
                type="button"
                onClick={() => setCollectChain("ethereum")}
                className={`cursor-pointer px-3 py-1 font-bold ${
                  collectChain === "ethereum"
                    ? "bg-zinc-900 text-white"
                    : "bg-white text-zinc-900 hover:bg-zinc-100"
                }`}
              >
                Collect USDC (Ethereum)
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={collectChain === "ethereum" ? collectEthAddr : collectSolAddr}
              onChange={(e) =>
                collectChain === "ethereum"
                  ? setCollectEthAddr(e.target.value)
                  : setCollectSolAddr(e.target.value)
              }
              placeholder={
                collectChain === "ethereum"
                  ? "Your Ethereum 0x... wallet address"
                  : "Your Solana wallet address"
              }
              className="min-w-0 w-full flex-1 rounded border-2 border-zinc-900 bg-white px-2.5 py-1.5 font-mono text-[11px] text-zinc-900 sm:min-w-[240px]"
            />
            <button
              type="button"
              disabled={collectBusy}
              onClick={() => void handleSavePayoutPref()}
              className="cursor-pointer border-2 border-zinc-900 bg-white px-3 py-1.5 font-bold text-zinc-900 hover:bg-zinc-100 disabled:opacity-50"
            >
              Save Preference
            </button>
            <button
              type="button"
              disabled={collectBusy || prizePoolAccruedMicro <= BigInt(0)}
              onClick={() => void handleCollectRewards()}
              className="cursor-pointer border-2 border-zinc-900 bg-emerald-600 px-3.5 py-1.5 font-black text-white hover:bg-emerald-700 disabled:opacity-50"
            >
              {collectBusy
                ? "Collecting…"
                : `Collect ${formatMicroUsdc(prizePoolAccruedMicro)} (${
                    collectChain === "ethereum" ? "ETH" : "SOL"
                  })`}
            </button>
          </div>

          {collectMsg && (
            <p className="font-semibold text-emerald-800">{collectMsg}</p>
          )}
          {collectErr && (
            <p className="font-semibold text-red-700">{collectErr}</p>
          )}

          {data.prizePools.pools.length > 0 && (
            <div className="rounded border border-zinc-300 bg-white p-2.5">
              <p className="mb-1.5 text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                Earnings by Prize Pool
              </p>
              <div className="divide-y divide-zinc-100">
                {data.prizePools.pools.map((p) => {
                  const poolAccrued = BigInt(p.accruedMicroUsdc || "0");
                  return (
                    <div
                      key={p.poolId}
                      className="flex flex-wrap items-center justify-between gap-2 py-1.5"
                    >
                      <Link
                        href={topicHref(p.topicType, p.topicKey, "/pools")}
                        className="font-semibold text-blue-700 underline hover:text-blue-900"
                      >
                        {p.label}
                      </Link>
                      <div className="flex items-center gap-2 font-mono text-[11px]">
                        <span className="font-bold text-emerald-700">
                          {formatMicroUsdc(poolAccrued)} claimable
                        </span>
                        {BigInt(p.claimedMicroUsdc || "0") > BigInt(0) ? (
                          <span className="text-zinc-500">
                            ({formatMicroUsdc(p.claimedMicroUsdc)} collected)
                          </span>
                        ) : null}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Withdraw Comment Earnings Drawer */}
      {activePanel === "withdraw" && (
        <div className="space-y-3 rounded border-2 border-emerald-700 bg-white p-4 text-xs shadow-[3px_3px_0_#18181b]">
          <div>
            <p className="text-sm font-black text-zinc-900">
              Withdraw Comment Earnings (USDC)
            </p>
            <p className="mt-0.5 text-[11px] text-zinc-600">
              Available to withdraw:{" "}
              <strong>{formatMicroUsdc(commentEarningsMicro)} USDC</strong>. (Reputation Wallet and Tip Jar balances cannot be withdrawn.)
            </p>
          </div>

          <div className="flex max-w-lg flex-col gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="number"
                min="0.01"
                step="0.01"
                value={withdrawAmount}
                onChange={(e) => setWithdrawAmount(e.target.value)}
                placeholder="Amount (USDC)"
                className="w-36 rounded border-2 border-zinc-900 px-2.5 py-1 text-xs text-zinc-900"
              />
              <button
                type="button"
                onClick={() =>
                  setWithdrawAmount(formatMicroUsdcInput(commentEarningsMicro))
                }
                className="cursor-pointer rounded border border-zinc-900 bg-zinc-100 px-2.5 py-1 text-[11px] font-bold text-zinc-900 hover:bg-zinc-200"
              >
                Max
              </button>
              <select
                value={withdrawChain}
                onChange={(e) => {
                  const c = e.target.value as PayoutChain;
                  setWithdrawChain(c);
                  setWithdrawAddress(
                    c === "ethereum"
                      ? data.ethWalletAddress || ethWalletAddress || ""
                      : data.walletAddress || solanaWalletAddress || ""
                  );
                }}
                className="rounded border-2 border-zinc-900 bg-white px-2 py-1 text-xs font-semibold text-zinc-900"
              >
                <option value="solana">USDC (Solana)</option>
                <option value="ethereum">USDC (Ethereum)</option>
              </select>
            </div>
            <input
              type="text"
              value={withdrawAddress}
              onChange={(e) => setWithdrawAddress(e.target.value)}
              placeholder={
                withdrawChain === "solana"
                  ? "Destination Solana USDC address"
                  : "Destination Ethereum (0x...) USDC address"
              }
              className="rounded border-2 border-zinc-900 px-2.5 py-1.5 font-mono text-[11px] text-zinc-900"
            />
            <div>
              <button
                type="button"
                disabled={withdrawBusy || commentEarningsMicro < BigInt(10000)}
                onClick={() => void handleWithdraw()}
                className="cursor-pointer border-2 border-zinc-900 bg-emerald-600 px-3.5 py-1.5 text-xs font-black text-white hover:bg-emerald-700 disabled:opacity-50"
              >
                {withdrawBusy ? "Submitting…" : "Request USDC Withdrawal"}
              </button>
            </div>
          </div>

          {withdrawSuccess && (
            <p className="font-semibold text-emerald-700">{withdrawSuccess}</p>
          )}
          {withdrawError && (
            <p className="font-semibold text-red-700">{withdrawError}</p>
          )}
        </div>
      )}

      {/* Fund Reputation Wallet or Tip Jar Drawer */}
      {(activePanel === "reputation" || activePanel === "tip_jar") && (
        <div className="space-y-3 rounded border-2 border-blue-700 bg-white p-4 text-xs shadow-[3px_3px_0_#18181b]">
          <div>
            <p className="text-sm font-black text-zinc-900">
              Fund {activePanel === "reputation" ? "Reputation Wallet" : "Tip Jar"} (USDC)
            </p>
            <p className="mt-0.5 text-[11px] text-zinc-600">
              {activePanel === "reputation"
                ? "Reputation deposits are permanent and non-refundable. Every $1 USDC adds +1 vote to your comments."
                : "Tip Jar deposits can only be used to tip other users in USDC and cannot be withdrawn."}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <label className="text-[11px] font-bold text-zinc-800">Amount (USDC):</label>
            <input
              type="text"
              inputMode="decimal"
              value={fundAmount}
              onChange={(e) => setFundAmount(e.target.value)}
              placeholder="10"
              className="w-24 rounded border-2 border-zinc-900 px-2 py-1 font-mono text-xs text-zinc-900"
            />
            {[1, 5, 25, 100].map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setFundAmount(String(preset))}
                className={`cursor-pointer rounded border px-2 py-0.5 font-mono text-[11px] font-bold ${
                  fundAmount === String(preset)
                    ? "border-zinc-900 bg-blue-100 text-blue-900"
                    : "border-zinc-300 bg-zinc-50 text-zinc-700 hover:bg-zinc-100"
                }`}
              >
                ${preset}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setFundChain("solana")}
              className={`cursor-pointer rounded border-2 border-zinc-900 px-3 py-1 text-[11px] font-bold ${
                fundChain === "solana"
                  ? "bg-blue-700 text-white"
                  : "bg-white text-zinc-900 hover:bg-zinc-100"
              }`}
            >
              USDC (Solana)
            </button>
            <button
              type="button"
              onClick={() => setFundChain("ethereum")}
              className={`cursor-pointer rounded border-2 border-zinc-900 px-3 py-1 text-[11px] font-bold ${
                fundChain === "ethereum"
                  ? "bg-blue-700 text-white"
                  : "bg-white text-zinc-900 hover:bg-zinc-100"
              }`}
            >
              USDC (Ethereum)
            </button>
          </div>

          {activeTreasury ? (
            <div className="rounded border border-zinc-200 bg-zinc-50 p-2.5 text-[11px]">
              <p className="mb-1 text-zinc-600">
                Comment Protocol {fundChain === "solana" ? "Solana" : "Ethereum"} USDC Treasury:
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <code className="break-all rounded bg-white px-1.5 py-0.5 font-mono text-zinc-900">
                  {activeTreasury}
                </code>
                <button
                  type="button"
                  onClick={() => void copyText("treasury", activeTreasury)}
                  className="cursor-pointer rounded border border-zinc-400 bg-white px-2 py-0.5 text-[10px] font-bold text-zinc-800 hover:bg-zinc-100"
                >
                  {copiedKey === "treasury" ? "Copied" : "Copy"}
                </button>
              </div>
            </div>
          ) : (
            <p className="text-[11px] text-amber-700">
              {fundChain === "solana" ? "Solana" : "Ethereum"} USDC treasury address is pending server configuration.
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={fundBusy || !activeTreasury}
              onClick={() => void handleSendUsdcFromWallet()}
              className="cursor-pointer border-2 border-zinc-900 bg-blue-700 px-3.5 py-1.5 text-xs font-black text-white hover:bg-blue-800 disabled:opacity-50"
            >
              {fundBusy
                ? "Processing…"
                : `Send $${fundAmount || "0"} USDC (${fundChain === "solana" ? "SOL" : "ETH"})`}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={manualTxHash}
              onChange={(e) => setManualTxHash(e.target.value)}
              placeholder={
                fundChain === "solana"
                  ? "Or paste confirmed Solana signature to verify…"
                  : "Or paste confirmed Ethereum 0x tx hash to verify…"
              }
              className="min-w-0 w-full flex-1 rounded border border-zinc-300 bg-white px-2.5 py-1 font-mono text-[11px] text-zinc-900 sm:min-w-[240px]"
            />
            <button
              type="button"
              disabled={fundBusy || !manualTxHash.trim()}
              onClick={() => void handleManualVerify()}
              className="cursor-pointer rounded border border-zinc-900 bg-white px-3 py-1 text-[11px] font-bold text-zinc-900 hover:bg-zinc-100 disabled:opacity-50"
            >
              Verify Tx
            </button>
          </div>

          {fundStatus && (
            <p className="font-semibold text-emerald-700">{fundStatus}</p>
          )}
          {fundError && <p className="font-semibold text-red-700">{fundError}</p>}
        </div>
      )}

      {/* Collapsible Wallet History */}
      {(data.ledger.length > 0 || data.withdrawals.length > 0) && (
        <div>
          <button
            type="button"
            onClick={() => setShowHistory((v) => !v)}
            className="cursor-pointer text-xs font-semibold text-zinc-600 underline hover:text-zinc-900"
          >
            {showHistory
              ? "Hide wallet history"
              : `Show wallet history (${data.ledger.length + data.withdrawals.length})`}
          </button>

          {showHistory && (
            <div className="mt-2 space-y-3 rounded border border-zinc-300 bg-white p-3 text-xs">
              {data.withdrawals.length > 0 && (
                <div>
                  <p className="mb-1 text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                    Withdrawal Requests ({data.withdrawals.length})
                  </p>
                  {data.withdrawals.map((w) => (
                    <div
                      key={w.id}
                      className="flex items-center justify-between gap-2 border-b border-zinc-100 py-1.5 last:border-b-0"
                    >
                      <span className="text-zinc-800">
                        <strong className="uppercase">
                          {w.chain === "ethereum" ? "ETH" : "SOL"}
                        </strong>{" "}
                        → <code className="font-mono text-[11px]">{shortAddr(w.destinationAddress)}</code>{" "}
                        <span
                          className={`ml-1 rounded px-1.5 py-0.5 text-[10px] font-bold uppercase ${
                            w.status === "completed" || w.status === "paid"
                              ? "bg-emerald-100 text-emerald-800"
                              : w.status === "failed" || w.status === "rejected"
                                ? "bg-red-100 text-red-800"
                                : "bg-amber-100 text-amber-800"
                          }`}
                        >
                          {w.status}
                        </span>
                        {w.payoutTxHash ? (
                          <>
                            {" "}
                            <a
                              href={
                                w.chain === "ethereum"
                                  ? `https://etherscan.io/tx/${encodeURIComponent(w.payoutTxHash)}`
                                  : `https://solscan.io/tx/${encodeURIComponent(w.payoutTxHash)}`
                              }
                              target="_blank"
                              rel="noopener noreferrer"
                              className="font-mono text-[10px] font-semibold text-blue-700 underline hover:text-blue-900"
                            >
                              tx ↗
                            </a>
                          </>
                        ) : null}
                      </span>
                      <span className="whitespace-nowrap font-mono font-bold text-zinc-900">
                        {formatMicroUsdc(w.amountMicroUsdc)}
                      </span>
                    </div>
                  ))}
                </div>
              )}

              {data.ledger.length > 0 && (
                <div>
                  {data.withdrawals.length > 0 && (
                    <p className="mb-1 text-[11px] font-bold uppercase tracking-wider text-zinc-500">
                      Ledger Activity ({data.ledger.length})
                    </p>
                  )}
                  {data.ledger.map((row) => {
                    const amt = BigInt(row.amountMicroUsdc || "0");
                    return (
                      <div
                        key={row.id}
                        className="flex items-center justify-between gap-2 border-b border-zinc-100 py-1.5 last:border-b-0"
                      >
                        <span className="text-zinc-800">
                          <strong className="capitalize">
                            {row.wallet.replace("_", " ")}
                          </strong>{" "}
                          · {row.note || row.kind}
                          {row.txHash ? (
                            <>
                              {" "}
                              <a
                                href={
                                  row.chain === "ethereum"
                                    ? `https://etherscan.io/tx/${encodeURIComponent(row.txHash)}`
                                    : `https://solscan.io/tx/${encodeURIComponent(row.txHash)}`
                                }
                                target="_blank"
                                rel="noopener noreferrer"
                                className="font-mono text-[10px] font-semibold text-blue-700 underline hover:text-blue-900"
                              >
                                tx ↗
                              </a>
                            </>
                          ) : null}
                        </span>
                        <span
                          className={`whitespace-nowrap font-mono font-bold ${
                            amt >= BigInt(0) ? "text-emerald-700" : "text-red-700"
                          }`}
                        >
                          {amt >= BigInt(0) ? "+" : ""}
                          {formatMicroUsdc(amt)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
