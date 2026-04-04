import Link from "next/link";

export function NavPills({
  active,
}: {
  active: "domains" | "locations" | "stars";
}) {
  const tab = (key: typeof active, href: string, icon: string, label: string) => {
    const on = active === key;
    return (
      <Link
        href={href}
        className={
          on
            ? "inline-flex items-center gap-1.5 rounded-full border border-white/80 bg-white/15 px-4 py-1.5 text-white shadow-[0_2px_0_rgba(255,255,255,0.2)]"
            : "inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-4 py-1.5 text-white/50 hover:border-white/25 hover:text-white/80"
        }
      >
        <span aria-hidden>{icon}</span> {label}
      </Link>
    );
  };

  return (
    <nav className="flex flex-wrap justify-center gap-3 text-sm font-medium">
      {tab("domains", "/", "🌐", "DOMAINS")}
      {tab("locations", "/locations", "📍", "LOCATIONS")}
      {tab("stars", "/stars", "✨", "STARS")}
    </nav>
  );
}
