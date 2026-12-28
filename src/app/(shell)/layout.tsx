import { Analytics } from "@vercel/analytics/next";
import { Providers } from "@/components/providers";

export default function ShellLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <Providers>
      <div className="page">
        <div className="bg" aria-hidden />
        {children}
      </div>
      <Analytics />
    </Providers>
  );
}
