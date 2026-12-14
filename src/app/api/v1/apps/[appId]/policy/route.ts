import { NextRequest, NextResponse } from "next/server";
import { v1CorsPreflight, withV1Cors } from "@/lib/protocol/cors";
import { getAppPolicy } from "@/lib/protocol/app-policy";

export async function OPTIONS(req: NextRequest) {
  return v1CorsPreflight(req);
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
