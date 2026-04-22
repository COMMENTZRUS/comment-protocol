export function normalizePodcastUrl(raw: string): string | null {
  const t = raw.trim();
  if (!t) return null;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  u.hash = "";
  if ((u.protocol === "https:" && u.port === "443") || (u.protocol === "http:" && u.port === "80")) {
    u.port = "";
  }
  if (u.pathname.length > 1 && u.pathname.endsWith("/")) {
    u.pathname = u.pathname.slice(0, -1);
  }
  return u.toString();
}

export function podcastEmbedUrl(sourceUrl: string): string | null {
  let u: URL;
  try {
    u = new URL(sourceUrl);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();

  if (host.includes("youtube.com")) {
    if (u.pathname === "/watch") {
      const id = u.searchParams.get("v");
      if (id) return `https://www.youtube.com/embed/${encodeURIComponent(id)}`;
    }
    if (u.pathname.startsWith("/embed/")) return sourceUrl;
  }
  if (host === "youtu.be") {
    const id = u.pathname.split("/").filter(Boolean)[0];
    if (id) return `https://www.youtube.com/embed/${encodeURIComponent(id)}`;
  }
  if (host.includes("vimeo.com")) {
    const id = u.pathname.split("/").filter(Boolean)[0];
    if (id && /^\d+$/.test(id)) return `https://player.vimeo.com/video/${id}`;
  }
  if (host.includes("spotify.com") && u.pathname.includes("/episode/")) {
    const parts = u.pathname.split("/").filter(Boolean);
    const idx = parts.indexOf("episode");
    if (idx >= 0 && parts[idx + 1]) {
      return `https://open.spotify.com/embed/episode/${encodeURIComponent(parts[idx + 1])}`;
    }
  }
  if (host.includes("soundcloud.com")) {
    return `https://w.soundcloud.com/player/?url=${encodeURIComponent(sourceUrl)}`;
  }
  return null;
}
