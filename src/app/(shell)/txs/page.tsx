import { SiteHeader } from "@/components/site-header";
import { AppShell } from "@/components/app-shell";
import { NavPills } from "@/components/nav-pills";
import { CommentThreadClient } from "@/components/comment-thread-client";
import { CommentForm } from "@/components/comment-form";
import { TxsSearch } from "@/components/txs-search";
import { TxsDetailPanel } from "@/components/txs-detail-panel";
import { ChainTxThreadStrip } from "@/components/context-thread-strip";
import { PrizePoolPanel } from "@/components/prize-pool-panel";
import { prisma } from "@/lib/prisma";
import { fetchScopedComments } from "@/lib/api-helpers";
import { isValidTxId, normalizeTxId } from "@/lib/chain-tx";
import {
  isSupportedTxChainId,
  TX_CHAIN_OPTIONS,
  txChainVm,
} from "@/lib/evm-chains";

export const dynamic = "force-dynamic";

export default async function TxsPage({
  searchParams,
}: {
  searchParams: Promise<{ chain?: string; hash?: string; reply?: string }>;
}) {
  const sp = await searchParams;
  const chainRaw = typeof sp.chain === "string" ? sp.chain.trim() : "";
  const hashRaw = typeof sp.hash === "string" ? sp.hash.trim() : "";
  const replyId =
    typeof sp.reply === "string" && sp.reply.length > 0 ? sp.reply : null;

  const chainParsed = chainRaw ? Number.parseInt(chainRaw, 10) : NaN;
  const chainId =
    Number.isFinite(chainParsed) && isSupportedTxChainId(chainParsed)
      ? chainParsed
      : TX_CHAIN_OPTIONS[0].chainId;

  const hash =
    isValidTxId(chainId, hashRaw) ? normalizeTxId(chainId, hashRaw) : "";
  const invalidHash = Boolean(hashRaw) && !hash;
  const invalidChain =
    Boolean(chainRaw) && !isSupportedTxChainId(chainParsed);

  const chainMeta = TX_CHAIN_OPTIONS.find((c) => c.chainId === chainId);

  let tree: Awaited<ReturnType<typeof fetchScopedComments>>["tree"] = [];
  let parentId: string | null = null;
  let dbLabel = "";
  let dbDegraded = false;

  if (hash) {
    try {
      const ct = await prisma.chainTransaction.findUnique({
        where: { chainId_txHash: { chainId, txHash: hash } },
      });
      if (ct) {
        dbLabel = ct.label;
        const scoped = await fetchScopedComments("chainTransactionId", ct.id);
        tree = scoped.tree;
        parentId =
          replyId && scoped.rows.some((r) => r.id === replyId) ? replyId : null;
      }
    } catch (e) {
      console.error("[TxsPage] DB query failed:", e);
      dbDegraded = true;
    }
  }

  const threadContext =
    hash && chainMeta
      ? ({
          mode: "chainTx" as const,
          chainId,
          txHash: hash,
        })
      : null;

  const invalidHashHint =
    txChainVm(chainId) === "solana"
      ? "Use a full Solana transaction signature (base58, typically ~88 characters)."
      : "Use a full EVM hash: 0x plus 64 hex characters.";

  return (
    <AppShell wide>
      <SiteHeader />
      <NavPills active="txs" />
      <div className="card">
        <h1 className="info-heading text-base">TXS</h1>
        <p className="info-text mt-2">
          Look up <strong className="font-semibold">EVM</strong> txs (Ethereum
          L1 and major L2s) or <strong className="font-semibold">Solana</strong>{" "}
          mainnet via public RPC.
        </p>
        <p className="info-text-secondary !mt-2 !text-zinc-600">
          Commentary only; not financial advice.
          {process.env.NODE_ENV !== "production" ? (
            <>
              {" "}
              Override RPC per chain with{" "}
              <span className="font-mono text-[11px]">CHAIN_RPC_&lt;chainId&gt;</span>{" "}
              (EVM) or <span className="font-mono text-[11px]">SOLANA_RPC_URL</span> /
              <span className="font-mono text-[11px]"> CHAIN_RPC_900000</span> for
              Solana.
            </>
          ) : null}
        </p>
      </div>
      <div className="card p-4">
        <TxsSearch
          key={`${chainRaw}|${hashRaw}`}
          initialChainId={chainId}
          initialHash={hashRaw}
        />
      </div>

      {invalidChain ? (
        <div className="card card-warn text-left">
          Unsupported chain <span className="font-mono">{chainRaw}</span>. Pick a
          chain from the list.
        </div>
      ) : null}
      {invalidHash ? (
        <div className="card card-warn text-left">
          Invalid transaction id{" "}
          <span className="font-mono">
            {hashRaw.length > 48 ? `${hashRaw.slice(0, 48)}…` : hashRaw}
          </span>
          . {invalidHashHint}
        </div>
      ) : null}

      {threadContext && chainMeta ? (
        <div className="card !bg-white !p-0 overflow-hidden">
          <ChainTxThreadStrip
            chainId={chainId}
            chainName={chainMeta.name}
            txHash={hash}
            summary={dbLabel || undefined}
          />
          <PrizePoolPanel
            topicType="tx"
            topicKey={`${chainId}:${hash}`}
            label={dbLabel || `${chainMeta.name} ${hash.slice(0, 12)}…`}
            embedded
          />
          <div className="grid gap-0 border-t-2 border-zinc-900 lg:grid-cols-2">
            <div className="border-b-2 border-zinc-900 bg-zinc-950 p-4 lg:border-b-0 lg:border-r-2">
              <h3 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-400">
                RPC (live)
              </h3>
              <TxsDetailPanel chainId={chainId} txHash={hash} />
            </div>
            <div className="flex min-h-0 flex-col gap-3 bg-transparent p-3">
              <div className="flex-1 rounded-md border border-white/25 bg-black/25 px-4 py-4 backdrop-blur-[1px]">
                <h2 className="mb-3 text-xs font-bold uppercase tracking-wider text-zinc-300">
                  Discussion
                </h2>
                {dbDegraded ? (
                  <p className="mb-3 rounded border border-amber-300/60 bg-amber-950/60 px-3 py-2 text-xs text-amber-200">
                    Comments are temporarily unavailable. Please refresh in a moment.
                  </p>
                ) : null}
                <CommentThreadClient
                  nodes={tree}
                  context={threadContext}
                  visualStyle="hn"
                />
              </div>
              <div className="rounded-md border border-white/25 bg-black/25 px-4 py-4 backdrop-blur-[1px]">
                <CommentForm
                  context={threadContext}
                  parentId={parentId}
                  visualStyle="hn"
                />
              </div>
            </div>
          </div>
        </div>
      ) : !hash ? (
        <p className="panel-dark">
          Choose a chain, paste a transaction id, and load to open the detail panel
          and comment thread.
        </p>
      ) : null}
    </AppShell>
  );
}
