export const metadata = {
  title: "Next Amplify Fixture",
  description:
    "Exercises SSR, static, ISR, OD revalidation, rewrites, redirects",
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
