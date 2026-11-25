import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getCommentTipInfo } from "@/lib/protocol/tips";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, {
    status: 204,
    headers: v1CorsHeaders(req.headers.get("origin")),
  });
}

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> },
) {
  const origin = _req.headers.get("origin");
  const { id } = await context.params;
  const info = await getCommentTipInfo(id);
  if (!info) {
    return withV1Cors(NextResponse.json({ error: "Comment not found" }, { status: 404 }), origin);
  }
  return withV1Cors(NextResponse.json(info), origin);
}
