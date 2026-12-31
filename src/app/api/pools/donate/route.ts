import { after, NextRequest, NextResponse } from "next/server";
import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getAuthedDbUser } from "@/lib/auth-user";
import { checkRateLimit, getClientIp, rateLimitResponse } from "@/lib/rate-limit";
import {
  firstPartyCorsHeaders,
  firstPartyCorsPreflight,
  withFirstPartyCors,
} from "@/lib/protocol/cors";
import { redactRpcError } from "@/lib/protocol/rpc";
import {
  deriveSolanaPoolAddresses,
  ETH_PRIZE_CHAIN_ID,
  ETH_USDC_ADDRESS,
  getEthFeeAddress,
  getEthPrizeTreasuryAddress,
  getSolanaFeeAddress,
  getSolanaPrizeTreasuryAddress,
  isValidPayoutChain,
  isValidTopicType,
  MIN_DONATION_MICRO_USDC,
  MIN_SOLANA_VAULT_FORWARD_MICRO_USDC,
  normalizeTopicKey,
  PRIZE_POOL_FEE_BPS,
  SOLANA_USDC_MINT,
  splitPrizePoolContribution,
} from "@/lib/prize-pools/config";
import {
  verifyEthUsdcDeposit,
  verifySolanaUsdcDeposit,
} from "@/lib/prize-pools/verify-usdc";
import {
  DuplicateDepositTxError,
  forwardSolanaPoolContributionToVault,
  isDepositTxAlreadyUsed,
  loadSolanaOperatorKeypair,
  recordVerifiedDonation,
  verifyUserOwnsDepositWallet,
} from "@/lib/prize-pools/service";
import { initializeSolanaMultiSplitterPool } from "@/lib/prize-pools/multisplitter-sync";
import {
  PRIVATE_TOPNEWS_BOARDS,
  resolveTopNewsBoardInfo,
} from "@/lib/protocol/category";

export const dynamic = "force-dynamic";

function scheduleAfter(task: () => Promise<unknown>): void {
  try {
    after(async () => {
      try {
        await task();
      } catch (err) {
        console.error("[api/pools/donate] background task failed:", redactRpcError(err));
      }
    });
  } catch {
    void task().catch(() => {});
  }
}

export async function OPTIONS(req: NextRequest) {
  return firstPartyCorsPreflight(req);
}

export async function POST(req: NextRequest) {
  const origin = req.headers.get("origin");
  const corsHeaders = firstPartyCorsHeaders(origin);

  const rl = await checkRateLimit(`pool-donate:${getClientIp(req)}`, 20, 60);
  if (!rl.allowed) {
    return rateLimitResponse(rl.retryAfterSeconds, corsHeaders);
  }

  let body: {
    topicType?: string;
    topicKey?: string;
    label?: string;
    chain?: string;
    txHash?: string;
  };
  try {
    body = (await req.json()) as typeof body;
  } catch {
    return withFirstPartyCors(NextResponse.json({ error: "Invalid JSON body." }, { status: 400 }), origin);
  }

  const rawType = (body.topicType ?? "").trim().toLowerCase();
  const rawKey = (body.topicKey ?? "").trim();
  const rawChain = (body.chain ?? "").trim().toLowerCase();
  const rawTxHash = (body.txHash ?? "").trim();

  if (!isValidTopicType(rawType)) {
    return withFirstPartyCors(NextResponse.json({ error: "Invalid topicType." }, { status: 400 }), origin);
  }
  if (!rawKey || rawKey.length > 256) {
    return withFirstPartyCors(NextResponse.json({ error: "Invalid topicKey." }, { status: 400 }), origin);
  }
  if (!isValidPayoutChain(rawChain)) {
    return withFirstPartyCors(
      NextResponse.json({ error: "chain must be 'solana' or 'ethereum'." }, { status: 400 }),
      origin
    );
  }
  const txHash = rawChain === "ethereum" ? rawTxHash.toLowerCase() : rawTxHash;
  if (!txHash || txHash.length > 140) {
    return withFirstPartyCors(NextResponse.json({ error: "Missing or invalid txHash." }, { status: 400 }), origin);
  }

  if (await isDepositTxAlreadyUsed(prisma, txHash)) {
    return withFirstPartyCors(
      NextResponse.json({ error: "This transaction has already been credited." }, { status: 409 }),
      origin
    );
  }

  let topicKey = normalizeTopicKey(rawType, rawKey);
  const isBoardPool = rawType === "board";

  // C-9: Strictly allowlist canonical public board topicKeys so attackers cannot mint
  // arbitrary board pools (`topnews:attacker-board`) or target private boards.
  if (isBoardPool) {
    if (!topicKey.startsWith("topnews:")) {
      return withFirstPartyCors(
        NextResponse.json({ error: "Invalid board topicKey." }, { status: 400 }),
        origin
      );
    }
    const boardInfo = resolveTopNewsBoardInfo(topicKey.slice("topnews:".length));
    if (!boardInfo || PRIVATE_TOPNEWS_BOARDS.has(boardInfo.slug)) {
      return withFirstPartyCors(
        NextResponse.json({ error: "Unsupported or private board topicKey." }, { status: 400 }),
        origin
      );
    }
    topicKey = `topnews:${boardInfo.slug}`;
  }

  // Read existing pool config without writing a DB row before auth & tx verification succeed.
  const existingPool = await prisma.prizePool.findUnique({
    where: { topicType_topicKey: { topicType: rawType, topicKey } },
  });

  // Board pools use the 96.5% pool / 3.5% protocol revenue split (supporting atomic 2-leg Solana transfers
  // to Privy Reserve + Privy Revenue wallets, or single-leg manual transfer to Privy Reserve / PDA).
  let donorAddress = "";
  let poolMicroUsdc = BigInt(0);
  let protocolFeeMicroUsdc = BigInt(0);
  let feeSettledOnChain = false;
  let needsVaultForward = false;
  let directPdaDeposit = false;
  let verifiedAgainstSharedTreasury = false;

  if (rawChain === "solana") {
    const derivedSol = deriveSolanaPoolAddresses(rawType, topicKey);
    const treasuryReserve = getSolanaPrizeTreasuryAddress();
    const solRevenue = getSolanaFeeAddress();
    const effectiveSplitterPda = existingPool?.solanaSplitterPda || derivedSol.splitterPda;

    if (isBoardPool) {
      // Check Privy Reserve (standard TopNews board flow) first, and fallback to PDA vault if sent directly.
      const [reserveRes, feeRes] = await Promise.all([
        verifySolanaUsdcDeposit({
          txSignature: txHash,
          expectedRecipientOwner: treasuryReserve,
          usdcMint: SOLANA_USDC_MINT,
        }),
        solRevenue !== treasuryReserve
          ? verifySolanaUsdcDeposit({
              txSignature: txHash,
              expectedRecipientOwner: solRevenue,
              usdcMint: SOLANA_USDC_MINT,
            })
          : Promise.resolve({ ok: false as const, error: "same wallet" }),
      ]);

      if (reserveRes.ok) {
        donorAddress = reserveRes.donorAddress;
        needsVaultForward = true;
        verifiedAgainstSharedTreasury = true;
        if (feeRes.ok && feeRes.amountMicroUsdc > BigInt(0)) {
          const total = reserveRes.amountMicroUsdc + feeRes.amountMicroUsdc;
          const expected = splitPrizePoolContribution(total);
          if (feeRes.amountMicroUsdc + BigInt(1) < expected.protocolFeeMicroUsdc) {
            return withFirstPartyCors(
              NextResponse.json(
                { error: "Solana protocol fee leg is below the 3.5% protocol fee." },
                { status: 400 }
              ),
              origin
            );
          }
          poolMicroUsdc = reserveRes.amountMicroUsdc;
          protocolFeeMicroUsdc = feeRes.amountMicroUsdc;
          feeSettledOnChain = true;
        } else {
          const split = splitPrizePoolContribution(reserveRes.amountMicroUsdc);
          poolMicroUsdc = split.poolMicroUsdc;
          protocolFeeMicroUsdc = split.protocolFeeMicroUsdc;
          feeSettledOnChain = false;
        }
      } else if (effectiveSplitterPda && derivedSol.reserveAuthorityPda) {
        const pdaOwner = existingPool?.solanaReserveAddress || derivedSol.reserveAuthorityPda;
        const pdaRes = await verifySolanaUsdcDeposit({
          txSignature: txHash,
          expectedRecipientOwner: pdaOwner,
          expectedRecipientAta: derivedSol.reserveUsdcAta,
          usdcMint: SOLANA_USDC_MINT,
        });
        if (!pdaRes.ok) {
          return withFirstPartyCors(
            NextResponse.json({ error: redactRpcError(reserveRes.error) }, { status: 400 }),
            origin
          );
        }
        // M-V4-22: Enforce the 3.5% protocol fee on direct PDA board deposits too
        if (solRevenue !== treasuryReserve) {
          if (!feeRes.ok || feeRes.amountMicroUsdc <= BigInt(0)) {
            return withFirstPartyCors(
              NextResponse.json(
                { error: "Direct board pool deposits must include the 3.5% protocol fee transfer." },
                { status: 400 }
              ),
              origin
            );
          }
          const total = pdaRes.amountMicroUsdc + feeRes.amountMicroUsdc;
          const expected = splitPrizePoolContribution(total);
          if (feeRes.amountMicroUsdc + BigInt(1) < expected.protocolFeeMicroUsdc) {
            return withFirstPartyCors(
              NextResponse.json(
                { error: "Solana protocol fee leg is below the 3.5% protocol fee." },
                { status: 400 }
              ),
              origin
            );
          }
          donorAddress = pdaRes.donorAddress;
          poolMicroUsdc = pdaRes.amountMicroUsdc;
          protocolFeeMicroUsdc = feeRes.amountMicroUsdc;
          feeSettledOnChain = true;
        } else {
          const split = splitPrizePoolContribution(pdaRes.amountMicroUsdc);
          donorAddress = pdaRes.donorAddress;
          poolMicroUsdc = split.poolMicroUsdc;
          protocolFeeMicroUsdc = split.protocolFeeMicroUsdc;
          feeSettledOnChain = false;
        }
        verifiedAgainstSharedTreasury = pdaOwner === treasuryReserve;
        directPdaDeposit = !verifiedAgainstSharedTreasury;
      } else {
        return withFirstPartyCors(
          NextResponse.json({ error: redactRpcError(reserveRes.error) }, { status: 400 }),
          origin
        );
      }
    } else {
      const expectedOwner = effectiveSplitterPda
        ? existingPool?.solanaReserveAddress || derivedSol.reserveAuthorityPda || treasuryReserve
        : treasuryReserve;
      verifiedAgainstSharedTreasury =
        !effectiveSplitterPda || expectedOwner === treasuryReserve;
      directPdaDeposit = Boolean(effectiveSplitterPda) && !verifiedAgainstSharedTreasury;
      const verified = await verifySolanaUsdcDeposit({
        txSignature: txHash,
        expectedRecipientOwner: expectedOwner,
        expectedRecipientAta: effectiveSplitterPda ? derivedSol.reserveUsdcAta : null,
        usdcMint: SOLANA_USDC_MINT,
      });
      if (!verified.ok) {
        return withFirstPartyCors(
          NextResponse.json({ error: redactRpcError(verified.error) }, { status: 400 }),
          origin
        );
      }
      donorAddress = verified.donorAddress;
      poolMicroUsdc = verified.amountMicroUsdc;
    }
  } else {
    const ethTreasury = getEthPrizeTreasuryAddress();
    const expectedEthRecipient =
      !isBoardPool && existingPool?.ethSplitterAddress
        ? existingPool.ethVaultAddress || ethTreasury
        : ethTreasury;
    if (!expectedEthRecipient) {
      return withFirstPartyCors(
        NextResponse.json(
          {
            error:
              "Ethereum USDC treasury address is not configured yet (NEXT_PUBLIC_ETH_PRIZE_TREASURY_ADDRESS).",
          },
          { status: 503 }
        ),
        origin
      );
    }
    verifiedAgainstSharedTreasury =
      !ethTreasury || expectedEthRecipient.toLowerCase() === ethTreasury.toLowerCase();
    const verified = await verifyEthUsdcDeposit({
      txHash,
      expectedRecipientAddress: expectedEthRecipient,
      usdcContract: ETH_USDC_ADDRESS,
      chainId: ETH_PRIZE_CHAIN_ID,
    });
    if (!verified.ok) {
      return withFirstPartyCors(
        NextResponse.json({ error: redactRpcError(verified.error) }, { status: 400 }),
        origin
      );
    }
    donorAddress = verified.donorAddress;
    if (isBoardPool) {
      const split = splitPrizePoolContribution(verified.amountMicroUsdc);
      poolMicroUsdc = split.poolMicroUsdc;
      protocolFeeMicroUsdc = split.protocolFeeMicroUsdc;
    } else {
      poolMicroUsdc = verified.amountMicroUsdc;
    }
  }

  // M-V4-22: Enforce minimum donation ($0.01 USDC) to prevent dust spam
  const grossDonationMicroUsdc = poolMicroUsdc + protocolFeeMicroUsdc;
  if (grossDonationMicroUsdc < MIN_DONATION_MICRO_USDC || poolMicroUsdc <= BigInt(0)) {
    return withFirstPartyCors(
      NextResponse.json(
        { error: "Minimum prize pool donation is $0.01 USDC." },
        { status: 400 }
      ),
      origin
    );
  }

  // C-9: Shared-treasury deposits MUST be authenticated and proven to originate from a wallet
  // owned by the caller so unauthenticated attackers cannot front-run/hijack another user's deposit.
  const user = await getAuthedDbUser(req.headers.get("authorization")).catch(() => null);
  if (verifiedAgainstSharedTreasury && !user) {
    return withFirstPartyCors(
      NextResponse.json(
        { error: "Authentication is required to verify a shared-treasury prize pool donation." },
        { status: 401 }
      ),
      origin
    );
  }
  if (user) {
    const ownsDonorWallet = await verifyUserOwnsDepositWallet(user, rawChain, donorAddress);
    if (!ownsDonorWallet) {
      return withFirstPartyCors(
        NextResponse.json(
          {
            error: "This transaction was sent from a wallet that is not linked to your account.",
          },
          { status: 403 }
        ),
        origin
      );
    }
  }

  try {
    const revenueWalletAddress =
      rawChain === "solana" ? getSolanaFeeAddress() : getEthFeeAddress();
    // M-V4-22: Record ProtocolRevenueEvent atomically inside the same DB transaction
    const { donation, pool: updatedPool } = await recordVerifiedDonation({
      topicType: rawType,
      topicKey,
      label: body.label,
      chain: rawChain,
      txHash,
      donorAddress,
      amountMicroUsdc: poolMicroUsdc,
      userId: user?.id ?? null,
      revenueEvent:
        protocolFeeMicroUsdc > BigInt(0)
          ? {
              source: "prize_pool_fee",
              revenueWalletAddress,
              feeBps: PRIZE_POOL_FEE_BPS,
              feeAmountMicroUsdc: protocolFeeMicroUsdc,
              settledOnChain: feeSettledOnChain,
              settlementTxHash: feeSettledOnChain ? txHash : null,
            }
          : null,
    });

    // M-V4-22, M-V4-37 & H-5: Gate server-paid Solana vault forwarding behind >= $1.00 USDC
    // and execute asynchronously inside Next.js `after()` so response latency never blocks on Solana RPC.
    // When a direct-PDA deposit targets an uninitialized pool (or a < $1.00 shared-treasury deposit skips
    // forwarding), still schedule idempotent `initializeSolanaMultiSplitterPool` in `after()` so the
    // on-chain PDA exists before daily settlement.
    if (
      needsVaultForward &&
      rawChain === "solana" &&
      poolMicroUsdc >= MIN_SOLANA_VAULT_FORWARD_MICRO_USDC
    ) {
      scheduleAfter(() =>
        forwardSolanaPoolContributionToVault({
          topicType: rawType,
          topicKey,
          amountMicroUsdc: poolMicroUsdc,
        })
      );
    } else if (
      rawChain === "solana" &&
      (directPdaDeposit ||
        (needsVaultForward && poolMicroUsdc < MIN_SOLANA_VAULT_FORWARD_MICRO_USDC))
    ) {
      scheduleAfter(async () => {
        const deployed = await initializeSolanaMultiSplitterPool({
          topicType: rawType,
          topicKey,
          dailyBps: updatedPool.dailyDistributionBps,
          operator: loadSolanaOperatorKeypair(),
        });
        if (
          deployed &&
          (updatedPool.solanaSplitterPda !== deployed.splitterPda ||
            updatedPool.solanaReserveAddress !== deployed.reserveAuthorityPda)
        ) {
          await prisma.prizePool.update({
            where: { id: updatedPool.id },
            data: {
              solanaSplitterPda: deployed.splitterPda,
              solanaReserveAddress: deployed.reserveAuthorityPda,
            },
          });
        }
      });
    }

    const totalBalance =
      updatedPool.solanaBalanceMicroUsdc + updatedPool.ethBalanceMicroUsdc;

    return withFirstPartyCors(
      NextResponse.json({
        ok: true,
        donation: {
          id: donation.id,
          chain: donation.chain,
          txHash: donation.txHash,
          donorAddress: donation.donorAddress,
          amountMicroUsdc: donation.amountMicroUsdc.toString(),
          poolMicroUsdc: poolMicroUsdc.toString(),
          protocolFeeMicroUsdc: protocolFeeMicroUsdc.toString(),
          verifiedOnChain: donation.verifiedOnChain,
        },
        pool: {
          id: updatedPool.id,
          solanaBalanceMicroUsdc: updatedPool.solanaBalanceMicroUsdc.toString(),
          ethBalanceMicroUsdc: updatedPool.ethBalanceMicroUsdc.toString(),
          totalBalanceMicroUsdc: totalBalance.toString(),
        },
      }),
      origin
    );
  } catch (err) {
    if (
      err instanceof DuplicateDepositTxError ||
      (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")
    ) {
      return withFirstPartyCors(
        NextResponse.json({ error: "This transaction has already been credited." }, { status: 409 }),
        origin
      );
    }
    console.error("[api/pools/donate] error:", redactRpcError(err));
    return withFirstPartyCors(
      NextResponse.json({ error: "Failed to record verified donation." }, { status: 500 }),
      origin
    );
  }
}
