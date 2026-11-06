export async function getServerSideProps() {
  return { props: { renderedAt: new Date().toISOString() } };
}

export default function Ssr({ renderedAt }) {
  return (
    <section>
      <h1>Pages Router SSR</h1>
      <p data-testid="pages-ssr-marker">{renderedAt}</p>
    </section>
  );
}
