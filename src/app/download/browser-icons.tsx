/** Simplified marks for browser tiles (not official trademark artwork). */

export function ChromeMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 64 64" width={48} height={48} aria-hidden>
      <circle cx="32" cy="32" r="30" fill="#fff" />
      <path
        d="M32 8 L54 46 H10 Z"
        fill="none"
        stroke="#5c9ded"
        strokeWidth="4"
        strokeLinejoin="round"
      />
      <path d="M32 20 A12 12 0 1 1 31.9 20" fill="#fbbc04" />
      <path d="M32 26 A6 6 0 1 1 32 26.01" fill="#34a853" />
    </svg>
  );
}

export function FirefoxMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 64 64" width={56} height={56} aria-hidden>
      <defs>
        <linearGradient id="ffg" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#ff7139" />
          <stop offset="100%" stopColor="#ffbd4f" />
        </linearGradient>
      </defs>
      <circle cx="32" cy="32" r="28" fill="#0099dd" />
      <path
        d="M48 18c-4 12-14 22-28 26-8-6-12-16-10-26 10 4 22 3 38 0z"
        fill="url(#ffg)"
        opacity={0.95}
      />
      <ellipse cx="28" cy="30" rx="10" ry="9" fill="#233" opacity={0.15} />
    </svg>
  );
}

export function BraveMark({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 64 64" width={48} height={48} aria-hidden>
      <rect width="64" height="64" rx="12" fill="#fff" />
      <path
        d="M32 14 L44 22 L42 36 L32 50 L22 36 L20 22 Z"
        fill="#fb542b"
        stroke="#d93a18"
        strokeWidth="1.5"
        strokeLinejoin="round"
      />
      <path d="M32 22 L38 34 H26 Z" fill="#fff5" />
    </svg>
  );
}
