export default function GuidesLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <section>
      <aside>Guides</aside>
      {children}
    </section>
  );
}
