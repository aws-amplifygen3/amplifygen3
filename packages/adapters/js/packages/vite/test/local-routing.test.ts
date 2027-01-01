import * as http from "http";
import { describe, expect, it } from "vitest";
import type { RouteConfiguration } from "@aws-amplifygen3/deployment-manifest";
import { forwardRequest, routesToCompute } from "../src/local-routing.js";

const acceptsHtml: RouteConfiguration["condition"] = {
  or: [
    { operationType: "Header", key: "Accept", operation: "Missing", value: "" },
    { operationType: "Header", key: "Accept", operation: "Eq", value: "" },
    {
      operationType: "Header",
      key: "Accept",
      operation: "Contains",
      value: "text/html",
    },
    {
      operationType: "Header",
      key: "Accept",
      operation: "Contains",
      value: "*/*",
    },
  ],
};

const compute = { kind: "compute", computeName: "api" } as const;

describe("routesToCompute", () => {
  const apiRoutes: RouteConfiguration[] = [
    { source: "^/api(?:/.*)?$", target: compute, fallback: compute },
    {
      source: "^/assets/app-DUwU7rsk\\.js$",
      target: { kind: "static", cacheControl: "x" },
    },
  ];

  it("matches compute prefixes on the path alone, query ignored", () => {
    expect(
      routesToCompute(apiRoutes, { url: "/api/items?limit=1", headers: {} }),
    ).toBe(true);
    expect(routesToCompute(apiRoutes, { url: "/apifoo", headers: {} })).toBe(
      false,
    );
    expect(
      routesToCompute(apiRoutes, {
        url: "/assets/app-DUwU7rsk.js",
        headers: {},
      }),
    ).toBe(false);
  });

  it("lets a failed condition skip the whole route and keep matching", () => {
    const pageRoutes: RouteConfiguration[] = [
      {
        source: "^/.*$",
        methods: ["GET", "HEAD"],
        condition: acceptsHtml,
        target: { kind: "rewrite", targetUri: "/index.html" },
      },
      { source: "^/.*$", target: compute },
    ];
    // An HTML request takes the rewrite, which Vite serves.
    expect(
      routesToCompute(pageRoutes, {
        url: "/deep/link",
        method: "GET",
        headers: { accept: "text/html" },
      }),
    ).toBe(false);
    // A JSON request skips it and lands on compute.
    expect(
      routesToCompute(pageRoutes, {
        url: "/deep/link",
        method: "GET",
        headers: { accept: "application/json" },
      }),
    ).toBe(true);
    // A POST never matches the GET/HEAD rewrite.
    expect(
      routesToCompute(pageRoutes, {
        url: "/deep/link",
        method: "POST",
        headers: { accept: "text/html" },
      }),
    ).toBe(true);
  });

  it("walks past headers routes and follows fallback-less rewrites", () => {
    const routes: RouteConfiguration[] = [
      {
        source: "^/.*$",
        target: { kind: "headers" },
        headers: { "x-site": "a" },
      },
      {
        source: "^/alias$",
        target: { kind: "rewrite", targetUri: "/api/real" },
      },
      { source: "^/api(?:/.*)?$", target: compute },
    ];
    expect(routesToCompute(routes, { url: "/alias", headers: {} })).toBe(true);
    expect(routesToCompute(routes, { url: "/other", headers: {} })).toBe(false);
  });

  it("sends everything unmatched-by-static to a root compute route", () => {
    const routes: RouteConfiguration[] = [
      {
        source: "^/assets/app-DUwU7rsk\\.js$",
        target: { kind: "static", cacheControl: "x" },
      },
      { source: "^/.*$", target: { kind: "compute", computeName: "pages" } },
    ];
    expect(routesToCompute(routes, { url: "/index.html", headers: {} })).toBe(
      true,
    );
    expect(routesToCompute(routes, { url: "/@author", headers: {} })).toBe(
      true,
    );
    expect(
      routesToCompute(routes, { url: "/assets/app-DUwU7rsk.js", headers: {} }),
    ).toBe(false);
  });
});

describe("forwardRequest", () => {
  it("forwards method, path, headers and body, and streams the answer back", async () => {
    const upstream = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      res.setHeader("x-answered-by", "upstream");
      res.end(
        JSON.stringify({
          method: req.method,
          url: req.url,
          host: req.headers.host,
          body: Buffer.concat(chunks).toString(),
        }),
      );
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const upstreamPort = (upstream.address() as { port: number }).port;

    const front = http.createServer((req, res) =>
      forwardRequest(upstreamPort, req, res),
    );
    await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
    const frontPort = (front.address() as { port: number }).port;

    try {
      const response = await fetch(`http://127.0.0.1:${frontPort}/submit?x=1`, {
        method: "POST",
        body: "payload",
      });
      expect(response.headers.get("x-answered-by")).toBe("upstream");
      expect(await response.json()).toMatchObject({
        method: "POST",
        url: "/submit?x=1",
        host: `127.0.0.1:${frontPort}`,
        body: "payload",
      });
    } finally {
      front.close();
      upstream.close();
    }
  });

  it("answers 502 when nothing listens", async () => {
    const front = http.createServer((req, res) => forwardRequest(1, req, res));
    await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
    const port = (front.address() as { port: number }).port;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/x`);
      expect(response.status).toBe(502);
    } finally {
      front.close();
    }
  });

  it("propagates a client disconnect to the upstream event stream", async () => {
    let open = 0;
    const upstream = http.createServer((req, res) => {
      open++;
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
      });
      res.write("data: first\n\n");
      const heartbeat = setInterval(() => res.write("data: beat\n\n"), 50);
      req.on("close", () => {
        clearInterval(heartbeat);
        open--;
      });
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    const upstreamPort = (upstream.address() as { port: number }).port;
    const front = http.createServer((req, res) =>
      forwardRequest(upstreamPort, req, res),
    );
    await new Promise<void>((resolve) => front.listen(0, "127.0.0.1", resolve));
    const frontPort = (front.address() as { port: number }).port;

    try {
      await new Promise<void>((resolve) => {
        const request = http.get(
          `http://127.0.0.1:${frontPort}/events`,
          (res) => {
            res.once("data", () => {
              request.destroy();
              resolve();
            });
          },
        );
      });
      const deadline = Date.now() + 2_000;
      while (open > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(open).toBe(0);
    } finally {
      front.close();
      upstream.close();
      upstream.closeAllConnections();
    }
  });
});
