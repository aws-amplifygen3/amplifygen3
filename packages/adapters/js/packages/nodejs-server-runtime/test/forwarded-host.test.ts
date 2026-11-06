import http from "node:http";
import { afterAll, describe, expect, it } from "vitest";
import { restoreForwardedHost } from "../src/forwarded-host.js";

describe("restoreForwardedHost", () => {
  restoreForwardedHost();
  const server = http.createServer((req, res) => {
    const rawHost = req.rawHeaders.filter(
      (_, i) => i % 2 === 1 && req.rawHeaders[i - 1].toLowerCase() === "host",
    );
    res.end(JSON.stringify({ host: req.headers.host, rawHost }));
  });
  const ready = new Promise<number>((resolve) =>
    server.listen(0, "127.0.0.1", () =>
      resolve((server.address() as { port: number }).port),
    ),
  );
  afterAll(() => server.close());

  async function get(headers: Record<string, string>) {
    const port = await ready;
    const res = await fetch(`http://127.0.0.1:${port}/`, { headers });
    return (await res.json()) as { host: string; rawHost: string[] };
  }

  it("replaces Host and rawHeaders with X-Forwarded-Host", async () => {
    const body = await get({ "x-forwarded-host": "app.example.com" });
    expect(body.host).toBe("app.example.com");
    expect(body.rawHost).toEqual(["app.example.com"]);
  });

  it("takes the first value of a multi-proxy list", async () => {
    const body = await get({
      "x-forwarded-host": "viewer.example, edge.internal",
    });
    expect(body.host).toBe("viewer.example");
  });

  it("leaves Host alone without a forwarded host", async () => {
    const body = await get({});
    expect(body.host).toMatch(/^127\.0\.0\.1:\d+$/);
  });
});
