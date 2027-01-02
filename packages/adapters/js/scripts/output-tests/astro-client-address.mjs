// Verify public Astro APIs in the built fixture through the hosting emulator.
import { isIP } from "node:net";
import {
  resolveAmplifyDir,
  serve,
  testAsync,
  assert,
  assertEqual,
  finish,
} from "./lib.mjs";
await serve(resolveAmplifyDir(), async (base) => {
  for (const [label, headers] of [
    ["plain", {}],
    [
      "spoofed forwarding headers",
      {
        "x-forwarded-for": "198.51.100.23, 192.0.2.1",
        "x-real-ip": "198.51.100.24",
        forwarded: "for=198.51.100.25",
        "cloudfront-viewer-address": "198.51.100.26:1234",
      },
    ],
  ]) {
    await testAsync(`SSR clientAddress (${label})`, async () => {
      const response = await fetch(`${base}/address`, { headers });
      assertEqual(response.status, 200, "SSR status");
      const address = /<p id="address">([^<]+)<\/p>/.exec(
        await response.text(),
      )?.[1];
      assert(isIP(address || ""), "SSR must expose an IP address");
      assert(
        address === "127.0.0.1" ||
          address === "::1" ||
          address === "::ffff:127.0.0.1",
        "local requests must use the socket peer",
      );
    });
    await testAsync(
      `endpoint and middleware clientAddress (${label})`,
      async () => {
        const response = await fetch(`${base}/address.json`, { headers });
        assertEqual(response.status, 200, "endpoint status");
        const body = await response.json();
        assert(isIP(body.address || ""), "endpoint must expose an IP address");
        assertEqual(
          body.middlewareAddress,
          body.address,
          "middleware and render must agree after signed-locals forwarding",
        );
        assert(
          body.address === "127.0.0.1" ||
            body.address === "::1" ||
            body.address === "::ffff:127.0.0.1",
          "forwarding headers must not replace the socket peer",
        );
      },
    );
  }
});
finish("astro-client-address");
