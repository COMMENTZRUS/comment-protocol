import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getThreadByTargetHash } from "@/lib/protocol/service";

const VALID_SORT = new Set(["newest", "reputation", "verified_human_first", "controversial"]);
const VALID_FILTER = new Set(["all", "verified_human", "high_reputation", "staked_claims"]);

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ targetHash: string }> },
) {
  const origin = req.headers.get("origin");
  const { targetHash } = await context.params;
  const appId = req.nextUrl.searchParams.get("appId")?.trim() ?? "topnews";
  const sort = req.nextUrl.searchParams.get("sort")?.trim() ?? "reputation";
  const filter = req.nextUrl.searchParams.get("filter")?.trim() ?? "all";
  const lens = req.nextUrl.searchParams.get("lens")?.trim() || undefined;

  if (!/^[a-f0-9]{64}$/.test(targetHash)) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid targetHash" }, { status: 400 }),
      origin,
    );
  }

  if (!VALID_SORT.has(sort)) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid sort parameter" }, { status: 400 }),
      origin,
    );
  }

  if (!VALID_FILTER.has(filter)) {
    return withV1Cors(
      NextResponse.json({ error: "Invalid filter parameter" }, { status: 400 }),
      origin,
    );
  }

  const comments = await getThreadByTargetHash(appId, targetHash, { sort, filter, lens });
  return withV1Cors(
    NextResponse.json({
      appId,
      targetHash,
      sort,
      filter,
      lens: lens ?? null,
      comments,
    }),
    origin,
  );
}
