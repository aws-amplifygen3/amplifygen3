// Check the public URL spellings through the emitted hosting route table.
import {
  resolveAmplifyDir,
  serve,
  testAsync,
  assert,
  assertEqual,
  finish,
} from "./lib.mjs";
const base = process.env.TEST_BASE || "/docs";
const slash = process.env.TEST_TRAILING_SLASH || "ignore";
const query = "?q=needle&tag=a&tag=b";
await serve(resolveAmplifyDir(), async (origin) => {
  for (const path of [base, base + "/"]) {
    await testAsync(`SSR index ${path} (${slash})`, async () => {
      const response = await fetch(origin + path + query, {
        redirect: "manual",
      });
      const redirects =
        slash === "always"
          ? path === base
          : slash === "never" && path.endsWith("/");
      assertEqual(response.status, redirects ? 301 : 200, "index status");
      const canonical = slash === "always" ? base + "/" : base;
      assertEqual(
        response.headers.get("location"),
        redirects ? canonical + query : null,
        "framework redirect preserves query",
      );
      await response.arrayBuffer();
      const followed = await fetch(origin + path + query);
      assertEqual(followed.status, 200, "followed index status");
      const html = await followed.text();
      assert(
        html.includes('id="home">SSR base home'),
        "must serve the SSR index",
      );
      assert(
        html.includes('id="query">needle'),
        "must preserve the search value",
      );
      assertEqual(
        new URL(followed.url).search,
        query,
        "preserve duplicate query keys",
      );
    });
  }
  await testAsync("keeps static assets under the base", async () => {
    const response = await fetch(origin + base + "/robots.txt");
    assertEqual(response.status, 200, "public asset status");
    assert(
      (await response.text()).includes("User-agent: *"),
      "public asset body",
    );
  });
  await testAsync("keeps prerendered pages under the base", async () => {
    const path = base + "/static" + (slash === "never" ? "" : "/");
    const response = await fetch(origin + path);
    assertEqual(response.status, 200, "prerendered status");
    assert(
      (await response.text()).includes("prerendered control"),
      "prerendered body",
    );
  });
  for (const path of [
    "/",
    base + "-other",
    base + "/missing" + (slash === "always" ? "/" : ""),
    ...(base.includes(".") ? [base.replace(".", "X")] : []),
  ]) {
    await testAsync(
      `does not widen base/index matching to ${path}`,
      async () => {
        const response = await fetch(origin + path, { redirect: "manual" });
        assertEqual(response.status, 404, "unrelated URL status");
        await response.arrayBuffer();
      },
    );
  }
});
finish("astro-ssr-base-index");
