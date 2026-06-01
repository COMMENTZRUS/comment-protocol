"use client";

import { IDKitWidget, VerificationLevel } from "@worldcoin/idkit";
import { usePrivy } from "@privy-io/react-auth";
import { useCallback, useState } from "react";

const APP_ID = process.env.NEXT_PUBLIC_WORLD_ID_APP_ID?.trim() ?? "";
const ACTION = process.env.NEXT_PUBLIC_WORLD_ID_ACTION?.trim() ?? "comment-protocol-humanity";

export function HumanityVerifyWidget() {
  const { authenticated, getAccessToken, user } = usePrivy();
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const wallet =
    (user as { wallet?: { address?: string } } | null)?.wallet?.address ??
    (user as { linkedAccounts?: { type: string; address?: string }[] } | null)?.linkedAccounts?.find(
      (a) => a.type === "wallet",
    )?.address;

  const onSuccess = useCallback(
    async (proof: {
      nullifier_hash: string;
      merkle_root: string;
      proof: string;
      verification_level?: string;
    }) => {
      setError(null);
      if (!authenticated || !wallet) {
        setError("Sign in with your Solana wallet first.");
        return;
      }
      const token = await getAccessToken();
      const res = await fetch("/api/v1/humanity/worldid/confirm", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          wallet,
          nullifierHash: proof.nullifier_hash,
          merkleRoot: proof.merkle_root,
          proof: proof.proof,
          verificationLevel: proof.verification_level ?? "orb",
        }),
      });
      const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (!res.ok) {
        setError(data?.error ?? "Verification failed");
        return;
      }
      setStatus("Verified human (tier 3). You can close this page.");
    },
    [authenticated, getAccessToken, wallet],
  );

  if (!APP_ID) {
    return (
      <p style={{ color: "#828282", fontSize: 14 }}>
        World ID is not configured on this deployment. Set <code>NEXT_PUBLIC_WORLD_ID_APP_ID</code>.
      </p>
    );
  }

  if (!authenticated) {
    return <p style={{ fontSize: 14 }}>Sign in with Privy (Solana wallet) to verify humanity.</p>;
  }

  return (
    <div style={{ marginTop: 16 }}>
      <IDKitWidget
        app_id={APP_ID}
        action={ACTION}
        signal={wallet ?? ""}
        onSuccess={onSuccess}
        verification_level={VerificationLevel.Orb}
      >
        {({ open }: { open: () => void }) => (
          <button
            type="button"
            onClick={open}
            style={{
              padding: "8px 16px",
              background: "#000",
              color: "#fff",
              border: "none",
              borderRadius: 4,
              cursor: "pointer",
            }}
          >
            Verify with World ID
          </button>
        )}
      </IDKitWidget>
      {status ? <p style={{ color: "#14b87a", marginTop: 12 }}>{status}</p> : null}
      {error ? <p style={{ color: "#c00", marginTop: 12 }}>{error}</p> : null}
    </div>
  );
}
