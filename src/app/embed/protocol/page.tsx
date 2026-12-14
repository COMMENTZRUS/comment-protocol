import { targetHash } from "@/lib/protocol/target";
import { ProtocolEmbedClient } from "@/components/protocol-embed/ProtocolEmbedClient";

export const dynamic = "force-dynamic";

export default async function ProtocolEmbedPage({
  searchParams,
}: {
  searchParams: Promise<{
    appId?: string;
    targetUrl?: string;
    url?: string;
    theme?: string;
    embedId?: string;
  }>;
}) {
  const sp = await searchParams;
  const appId = sp.appId?.trim() || "commentprotocol";
  const targetUrl = sp.targetUrl?.trim() || sp.url?.trim();
  const theme = sp.theme === "dark" ? "dark" : "light";
  const embedId = sp.embedId?.trim() || "";

  if (!targetUrl) {
    return (
      <div
        style={{
          padding: 16,
          fontFamily: "Verdana, sans-serif",
          fontSize: 12,
          background: theme === "dark" ? "#09090b" : "#f6f6ef",
          color: theme === "dark" ? "#f4f4f5" : "#222",
        }}
      >
        Missing <code>url</code> (or <code>targetUrl</code>) query parameter.
      </div>
    );
  }

  const hash = targetHash("url", targetUrl);

  return (
    <ProtocolEmbedClient
      appId={appId}
      targetHash={hash}
      targetUrl={targetUrl}
      theme={theme}
      embedId={embedId}
    />
  );
}
