import { targetHash } from "@/lib/protocol/target";
import { ProtocolEmbedClient } from "@/components/protocol-embed/ProtocolEmbedClient";

export const dynamic = "force-dynamic";

export default async function ProtocolEmbedPage({
  searchParams,
}: {
  searchParams: Promise<{ appId?: string; targetUrl?: string }>;
}) {
  const sp = await searchParams;
  const appId = sp.appId?.trim() || "topnews";
  const targetUrl = sp.targetUrl?.trim();

  if (!targetUrl) {
    return (
      <div style={{ padding: 16, fontFamily: "Verdana, sans-serif", fontSize: 12 }}>
        Missing <code>targetUrl</code> query parameter.
      </div>
    );
  }

  const hash = targetHash("url", targetUrl);

  return <ProtocolEmbedClient appId={appId} targetHash={hash} targetUrl={targetUrl} />;
}
