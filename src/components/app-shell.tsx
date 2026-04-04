export function AppShell({
  children,
  wide,
}: {
  children: React.ReactNode;
  wide?: boolean;
}) {
  return (
    <main className={wide ? "content content--wide" : "content"}>{children}</main>
  );
}
