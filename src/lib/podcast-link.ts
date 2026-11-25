const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtube-nocookie.com",
  "www.youtube-nocookie.com",
]);

const YOUTU_BE_HOSTS = new Set(["youtu.be", "www.youtu.be"]);

const VIMEO_HOSTS = new Set(["vimeo.com", "www.vimeo.com", "player.vimeo.com"]);

const SPOTIFY_HOSTS = new Set(["open.spotify.com", "play.spotify.com"]);

const SOUNDCLOUD_HOSTS = new Set([
  "soundcloud.com",
  "www.soundcloud.com",
  "m.soundcloud.com",
]);

const YOUTUBE_ID_RE = /^[A-Za-z0-9_-]{11}$/;
const VIMEO_ID_RE = /^\d+$/;
const SPOTIFY_TYPES = new Set(["episode", "show", "track", "playlist"]);
const SPOTIFY_ID_RE = /^[A-Za-z0-9]{10,40}$/;
const SOUNDCLOUD_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

function parseCleanSoundCloudUrl(u: URL): string | null {
  if (u.protocol !== "https:" || u.username || u.password) return null;
  if (!SOUNDCLOUD_HOSTS.has(u.hostname.toLowerCase())) return null;
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts.length < 2 || parts.length > 3) return null;
  for (const seg of parts) {
    if (seg === "." || seg === ".." || !SOUNDCLOUD_SEGMENT_RE.test(seg)) {
      return null;
    }
  }
  return `https://soundcloud.com/${parts.join("/")}`;
}

export function normalizePodcastUrl(raw: string): string | null {
  const t = raw.trim();
  if (!t || t.length > 2048) return null;
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return null;
  }
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;
  u.hash = "";
  if (u.port === "443") {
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
  if (u.protocol !== "https:") return null;
  if (u.username || u.password) return null;

  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split("/").filter(Boolean);

  if (YOUTUBE_HOSTS.has(host)) {
    if (u.pathname === "/watch") {
      const id = u.searchParams.get("v");
      if (id && YOUTUBE_ID_RE.test(id)) {
        return `https://www.youtube.com/embed/${id}`;
      }
      return null;
    }
    if (
      (parts[0] === "embed" || parts[0] === "shorts" || parts[0] === "live") &&
      parts[1] &&
      YOUTUBE_ID_RE.test(parts[1])
    ) {
      return `https://www.youtube.com/embed/${parts[1]}`;
    }
    return null;
  }

  if (YOUTU_BE_HOSTS.has(host)) {
    const id = parts[0];
    if (id && YOUTUBE_ID_RE.test(id)) {
      return `https://www.youtube.com/embed/${id}`;
    }
    return null;
  }

  if (VIMEO_HOSTS.has(host)) {
    const id =
      host === "player.vimeo.com" && parts[0] === "video" ? parts[1] : parts[0];
    if (id && VIMEO_ID_RE.test(id) && id.length <= 20) {
      return `https://player.vimeo.com/video/${id}`;
    }
    return null;
  }

  if (SPOTIFY_HOSTS.has(host)) {
    let idx = 0;
    if (parts[idx] === "embed") idx += 1;
    if (parts[idx]?.startsWith("intl-")) idx += 1;
    const type = parts[idx];
    const id = parts[idx + 1];
    if (type && SPOTIFY_TYPES.has(type) && id && SPOTIFY_ID_RE.test(id)) {
      return `https://open.spotify.com/embed/${type}/${id}`;
    }
    return null;
  }

  if (SOUNDCLOUD_HOSTS.has(host)) {
    const clean = parseCleanSoundCloudUrl(u);
    if (clean) {
      return `https://w.soundcloud.com/player/?url=${encodeURIComponent(clean)}`;
    }
    return null;
  }

  return null;
}

export function isSafePodcastEmbedUrl(url: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return false;
  if (u.username || u.password || u.port || u.hash) return false;

  const host = u.hostname.toLowerCase();
  const parts = u.pathname.split("/").filter(Boolean);

  if (host === "www.youtube.com" || host === "www.youtube-nocookie.com") {
    return (
      u.search === "" &&
      parts.length === 2 &&
      parts[0] === "embed" &&
      YOUTUBE_ID_RE.test(parts[1])
    );
  }

  if (host === "player.vimeo.com") {
    return (
      u.search === "" &&
      parts.length === 2 &&
      parts[0] === "video" &&
      VIMEO_ID_RE.test(parts[1]) &&
      parts[1].length <= 20
    );
  }

  if (host === "open.spotify.com") {
    return (
      u.search === "" &&
      parts.length === 3 &&
      parts[0] === "embed" &&
      SPOTIFY_TYPES.has(parts[1]) &&
      SPOTIFY_ID_RE.test(parts[2])
    );
  }

  if (host === "w.soundcloud.com") {
    if (u.pathname !== "/player/" && u.pathname !== "/player") return false;
    const paramKeys = Array.from(u.searchParams.keys());
    if (paramKeys.length !== 1 || paramKeys[0] !== "url") return false;
    const target = u.searchParams.get("url");
    if (!target) return false;
    let targetUrl: URL;
    try {
      targetUrl = new URL(target);
    } catch {
      return false;
    }
    return parseCleanSoundCloudUrl(targetUrl) !== null;
  }

  return false;
}
