import { NextRequest, NextResponse } from "next/server";
import { getAuthedDbUser } from "@/lib/auth-user";
import { v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { getCommentsByUserId } from "@/lib/protocol/service";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
}

export async function GET(req: NextRequest) {
  const origin = req.headers.get("origin");
  const authed = await getAuthedDbUser(req.headers.get("authorization"));
  if (!authed) {
    return withV1Cors(NextResponse.json({ error: "Unauthorized" }, { status: 401 }), origin);
  }

  const comments = await getCommentsByUserId(authed.id);
  return withV1Cors(
    NextResponse.json({
      privyDid: authed.privyDid,
      username: authed.username,
      comments,
    }),
    origin,
  );
}
