export const metadata = {
  title: "OpenNext Amplify Fixture",
  description: "Next.js app built through the OpenNext-based Amplify adapter",
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
