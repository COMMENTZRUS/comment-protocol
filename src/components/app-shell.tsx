import Link from "next/link";

export function AppShell({
  children,
  wide,
}: {
  children: React.ReactNode;
  wide?: boolean;
}) {
  return (
    <main className={wide ? "content content--wide" : "content"}>
      {children}
      <footer className="mt-6 border-t border-white/15 pt-3 pb-4 text-center text-xs text-zinc-400">
        <span>© {new Date().getFullYear()} Unstoppable Code LLC</span>
        <span className="mx-2 opacity-50">·</span>
        <Link href="/terms" className="underline underline-offset-2 hover:text-zinc-200">
          Terms of Service
        </Link>
        <span className="mx-2 opacity-50">·</span>
        <Link href="/terms#prize-pools" className="underline underline-offset-2 hover:text-zinc-200">
          Prize Pool Rules
        </Link>
        <span className="mx-2 opacity-50">·</span>
        <Link href="/privacy" className="underline underline-offset-2 hover:text-zinc-200">
          Privacy Policy
        </Link>
      </footer>
    </main>
  );
}
