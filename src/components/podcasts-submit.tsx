"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useAppAuth } from "@/components/app-auth-context";

export function PodcastsSubmit() {
  const { ready, authenticated, login, getAccessToken } = useAppAuth();
  const router = useRouter();
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [pending, setPending] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const submittingRef = useRef(false);

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (submittingRef.current) return;
    setMsg(null);
    const t = url.trim();
    if (!t) return;
    if (!authenticated) {
      login();
      return;
    }
    submittingRef.current = true;
    setPending(true);
    try {
      const token = await getAccessToken();
      if (!token) {
        setMsg("Could not read session.");
        return;
      }
      const res = await fetch("/api/podcasts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ url: t, title: title.trim() || undefined }),
      });
      const j = (await res.json().catch(() => null)) as
        | { error?: string; podcast?: { id: string } }
        | null;
      if (!res.ok || !j?.podcast?.id) {
        setMsg(j?.error ?? "Could not submit podcast link");
        return;
      }
      setUrl("");
      setTitle("");
      router.push(`/podcasts?id=${encodeURIComponent(j.podcast.id)}`);
      router.refresh();
    } catch {
      setMsg("Network error while submitting podcast link. Please try again.");
    } finally {
      submittingRef.current = false;
      setPending(false);
    }
  }

  return (
    <form onSubmit={onSubmit} className="card p-4 space-y-3">
      <p className="info-heading text-base">Submit podcast/video link</p>
      <div className="grid gap-2 sm:grid-cols-[1fr_220px_auto] sm:items-end">
        <label className="text-xs font-bold uppercase tracking-wide text-zinc-500">
          URL
          <input
            className="cp-input"
            placeholder="https://youtube.com/watch?v=..."
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </label>
        <label className="text-xs font-bold uppercase tracking-wide text-zinc-500">
          title (optional)
          <input
            className="cp-input"
            placeholder="Episode title"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            maxLength={140}
          />
        </label>
        <button
          type="submit"
          className="cta cta-inline disabled:cursor-not-allowed disabled:opacity-50"
          disabled={!ready || pending || !url.trim()}
        >
          {!authenticated ? "log in to submit" : pending ? "submitting..." : "submit"}
        </button>
      </div>
      {msg ? <p className="text-sm text-red-600">{msg}</p> : null}
      <p className="info-text-secondary !mt-0">
        Supported embeds: YouTube, Vimeo, Spotify episode, SoundCloud.
      </p>
    </form>
  );
}
