import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/**
 * Public readiness check: helps the UI explain 401s when the client app ID is set
 * but the server secret is missing.
 */
export async function GET() {
  const clientAppIdConfigured = Boolean(
    process.env.NEXT_PUBLIC_PRIVY_APP_ID?.trim()
  );
  const serverSecretConfigured = Boolean(process.env.PRIVY_APP_SECRET?.trim());
  return NextResponse.json({
    clientAppIdConfigured,
    serverSecretConfigured,
  } satisfies {
    clientAppIdConfigured: boolean;
    serverSecretConfigured: boolean;
  });
}
