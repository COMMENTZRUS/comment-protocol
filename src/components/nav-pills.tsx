import Link from "next/link";

export function NavPills({
  active,
}: {
  active:
    | "domains"
    | "pools"
    | "locations"
    | "podcasts"
    | "stars"
    | "markets"
    | "txs"
    | "memes"
    | "hall"
    | "sponsors"
    | "developers"
    | "faq";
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
      <div className="nav-pills-row">
        {tab("domains", "/", "🌐", "WEBSITES")}
        {tab("pools", "/pools", "💰", "PRIZE POOLS")}
        {tab("sponsors", "/sponsors", "🏷️", "SPONSORS")}
        {tab("developers", "/developers", "🛠️", "DEVELOPERS")}
        <a
          href="https://topnews.network"
          className="nav-pill"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span aria-hidden>📺</span> NEWS
        </a>
      </div>
      <div className="nav-pills-row">
        {tab("memes", "/memes", "🤣", "MEMES")}
        {tab("locations", "/locations", "📍", "PLACES")}
        {tab("markets", "/markets", "📈", "MARKETS")}
        {tab("podcasts", "/podcasts", "📻", "PODCASTS")}
        {tab("stars", "/stars", "✨", "STARS")}
      </div>
      <div className="nav-pills-row">
        {tab("txs", "/txs", "💸", "TXS")}
        {tab("hall", "/hall-of-fame", "🏆", "HALL OF FAME")}
        <a
          href="https://opensea.io/collection/original-sixty-nine"
          className="nav-pill"
          target="_blank"
          rel="noopener noreferrer"
        >
          <span aria-hidden>🪙</span> THE OG COLLECTION
        </a>
        {tab("faq", "/faq", "❓", "FAQ")}
      </div>
    </nav>
  );
}
