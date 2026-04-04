export default function ShellLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <div className="page">
      <div className="bg" aria-hidden />
      {children}
    </div>
  );
}
