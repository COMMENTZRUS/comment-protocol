import { NextResponse } from "next/server";
import {
  cronAuthFailureResponse,
  cronNotConfiguredResponse,
  getCronSecrets,
  verifyCronBearer,
} from "@/lib/cron-auth";
import { processPendingCommitsWithDetails } from "@/lib/protocol/committer";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function GET(req: Request) {
  const secrets = getCronSecrets();

  if (secrets.length === 0) {
    return cronNotConfiguredResponse();
  }
  if (!verifyCronBearer(req.headers.get("authorization"))) {
    return cronAuthFailureResponse();
  }

  const result = await processPendingCommitsWithDetails(1000);
  return NextResponse.json(result);
}

export const POST = GET;
