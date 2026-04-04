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
        className={on ? "nav-pill nav-pill--active" : "nav-pill"}
      >
        <span aria-hidden>{icon}</span> {label}
      </Link>
    );
  };

  return (
    <nav className="nav-pills" aria-label="Sections">
      {tab("domains", "/", "🌐", "DOMAINS")}
      {tab("locations", "/locations", "📍", "LOCATIONS")}
      {tab("stars", "/stars", "✨", "STARS")}
    </nav>
  );
}
