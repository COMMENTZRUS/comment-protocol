"use client";

import { usePathname, useRouter } from "next/navigation";

type Option = {
  value: string;
  label: string;
};

const OPTIONS: Option[] = [
  { value: "/", label: "Websites" },
  { value: "/locations", label: "Places" },
  { value: "/markets", label: "Markets" },
  { value: "/stars", label: "Stars" },
  { value: "/txs", label: "Txs" },
  { value: "/memes", label: "🤣 Memes" },
  { value: "https://topnews.commentprotocol.com", label: "📺 News" },
];

export function HomeSectionSelect() {
  const router = useRouter();
  const pathname = usePathname();
  const active = OPTIONS.some((o) => o.value === pathname) ? pathname : "/";

  return (
    <div className="home-section-select-wrap">
      <label htmlFor="home-section-select" className="home-section-select-label">
        browse section
      </label>
      <select
        id="home-section-select"
        className="home-section-select"
        value={active}
        onChange={(e) => {
          const target = e.target.value;
          if (/^https?:\/\//i.test(target)) {
            window.location.href = target;
            return;
          }
          router.push(target);
        }}
      >
        {OPTIONS.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </div>
  );
}
