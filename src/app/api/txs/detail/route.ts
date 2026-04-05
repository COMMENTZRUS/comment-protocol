import { NextRequest, NextResponse } from "next/server";
import { fetchTransactionDetail } from "@/lib/eth-json-rpc";
import { explorerTxUrl, isSupportedChainId } from "@/lib/evm-chains";
import { isValidTxHash, normalizeTxHash } from "@/lib/chain-tx";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const chainRaw = req.nextUrl.searchParams.get("chainId");
  const hashRaw = (req.nextUrl.searchParams.get("hash") ?? "").trim();
  const chainId = chainRaw != null ? Number.parseInt(chainRaw, 10) : NaN;
  if (!Number.isFinite(chainId) || !isSupportedChainId(chainId)) {
    return NextResponse.json({ error: "Invalid or unsupported chainId" }, { status: 400 });
  }
  const hash = normalizeTxHash(hashRaw);
  if (!isValidTxHash(hash)) {
    return NextResponse.json({ error: "Invalid transaction hash" }, { status: 400 });
  }

  try {
    const detail = await fetchTransactionDetail(chainId, hash);
    if (!detail) {
      return NextResponse.json({ error: "Transaction not found" }, { status: 404 });
    }
    return NextResponse.json({
      ...detail,
      explorerUrl: explorerTxUrl(chainId, hash),
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "RPC failed";
    return NextResponse.json({ error: msg }, { status: 502 });
  }
}
