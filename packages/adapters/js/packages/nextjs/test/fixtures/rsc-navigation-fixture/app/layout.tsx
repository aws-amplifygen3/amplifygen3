import Link from "next/link";

export const metadata = { title: "RSC navigation fixture" };

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>
        <nav>
          <Link href="/">Home</Link> <Link href="/about">About</Link>{" "}
          <Link href="/guides/intro">Intro</Link>{" "}
          <Link href="/blog/hello">Blog</Link> <Link href="/isr">ISR</Link>
        </nav>
        {children}
      </body>
    </html>
  );
}
