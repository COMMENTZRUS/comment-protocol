type Props = {
  title: string;
  description: string;
  /** e.g. hn for thread page */
  visualStyle?: "default" | "hn";
};

export function PrivyConfigPlaceholder({
  title,
  description,
  visualStyle = "default",
}: Props) {
  const showEnvHint = process.env.NODE_ENV !== "production";

  if (visualStyle === "hn") {
    return (
      <div className="border border-[#ff6600]/40 bg-[#f6f6ef] p-3 text-[12px] text-black">
        <p className="font-bold text-black">{title}</p>
        <p className="mt-1 text-[#333]">{description}</p>
        {showEnvHint ? (
          <p className="mt-2 text-[11px] text-[#828282]">
            Set{" "}
            <code className="rounded bg-white px-1 font-mono text-[10px]">
              NEXT_PUBLIC_PRIVY_APP_ID
            </code>{" "}
            and{" "}
            <code className="rounded bg-white px-1 font-mono text-[10px]">
              PRIVY_APP_SECRET
            </code>{" "}
            (e.g. in Vercel env or <code className="font-mono text-[10px]">.env</code>).
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="card">
      <p className="info-text font-bold">{title}</p>
      <p className="info-text-secondary mt-1 !text-zinc-600">{description}</p>
      {showEnvHint ? (
        <p className="mt-2 text-xs text-zinc-500">
          Set{" "}
          <code className="rounded bg-zinc-100 px-1 font-mono text-[11px]">
            NEXT_PUBLIC_PRIVY_APP_ID
          </code>{" "}
          and{" "}
          <code className="rounded bg-zinc-100 px-1 font-mono text-[11px]">
            PRIVY_APP_SECRET
          </code>{" "}
          in Vercel or <code className="font-mono text-[11px]">.env</code>, then redeploy.
        </p>
      ) : null}
    </div>
  );
}
