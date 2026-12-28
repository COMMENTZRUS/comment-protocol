import { NextRequest, NextResponse } from "next/server";
import { v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { redactRpcError } from "@/lib/protocol/rpc";
import { getCommentTipInfo } from "@/lib/protocol/tips";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ commentId: string }> },
) {
  const origin = req.headers.get("origin");
  try {
    const { commentId } = await context.params;
    const info = await getCommentTipInfo(commentId);
    if (!info) {
      return withV1Cors(NextResponse.json({ error: "Comment not found" }, { status: 404 }), origin);
    }
    return withV1Cors(NextResponse.json(info), origin);
  } catch (err) {
    console.error("[api/v1/comment/tip] error:", redactRpcError(err));
    return withV1Cors(
      NextResponse.json({ error: "Could not load comment tip info" }, { status: 500 }),
      origin,
    );
  }
}
