import { NextRequest, NextResponse } from "next/server";
import { withV1Cors, v1CorsHeaders } from "@/lib/protocol/cors";
import { getAppPolicy } from "@/lib/protocol/app-policy";

export async function OPTIONS(req: NextRequest) {
  return new NextResponse(null, { status: 204, headers: v1CorsHeaders(req.headers.get("origin")) });
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ appId: string }> },
) {
  const origin = req.headers.get("origin");
  const { appId } = await context.params;
  const policy = await getAppPolicy(appId);
  if (!policy) {
    return withV1Cors(NextResponse.json({ error: "App not found" }, { status: 404 }), origin);
  }
  return withV1Cors(NextResponse.json(policy), origin);
}
