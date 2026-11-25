import { NextRequest, NextResponse } from "next/server";
import { explorerTxUrl, isSupportedTxChainId, txChainVm } from "@/lib/evm-chains";
import { isValidTxId, normalizeTxId } from "@/lib/chain-tx";
import { fetchTxDetail } from "@/lib/tx-fetch";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const rl = await checkRateLimit(`txs:detail:${getClientIp(req)}`, 60, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds);
  }

  const chainRaw = req.nextUrl.searchParams.get("chainId");
  const hashRaw = (req.nextUrl.searchParams.get("hash") ?? "").trim();
  if ((chainRaw && chainRaw.length > 20) || hashRaw.length > 200) {
    return NextResponse.json({ error: "Query parameter too long" }, { status: 400 });
  }
  const chainId = chainRaw != null ? Number.parseInt(chainRaw, 10) : NaN;
  if (!Number.isFinite(chainId) || !isSupportedTxChainId(chainId)) {
    return NextResponse.json({ error: "Invalid or unsupported chainId" }, { status: 400 });
  }
  if (!isValidTxId(chainId, hashRaw)) {
    return NextResponse.json(
      {
        error:
          txChainVm(chainId) === "solana"
            ? "Invalid Solana signature (base58, ~88 characters)"
            : "Invalid EVM transaction hash (0x + 64 hex)",
      },
      { status: 400 }
    );
  }
  const hash = normalizeTxId(chainId, hashRaw);

  try {
    const detail = await fetchTxDetail(chainId, hash);
    if (!detail) {
      return NextResponse.json({ error: "Transaction not found" }, { status: 404 });
    }
    return NextResponse.json({
      ...detail,
      explorerUrl: explorerTxUrl(chainId, hash),
      vm: txChainVm(chainId),
    });
  } catch {
    return NextResponse.json(
      { error: "Blockchain RPC temporarily unavailable" },
      { status: 502 }
    );
  }
}
