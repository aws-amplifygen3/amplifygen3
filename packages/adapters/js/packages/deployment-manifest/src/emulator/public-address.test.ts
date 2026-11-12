import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import {
  fetchPinned,
  isPublicAddress,
  resolvePublicAddress,
  resolvesToPublicAddress,
} from "./public-address.js";

describe("isPublicAddress", () => {
  it("refuses loopback, private, link-local, CGNAT and unspecified addresses", () => {
    for (const host of [
      "127.0.0.1",
      "127.8.8.8",
      "10.0.0.5",
      "172.16.0.1",
      "172.31.255.254",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "100.127.255.255",
      "0.0.0.0",
      "::1",
      "[::1]",
      "::",
      "fd00::1",
      "fc00::1",
      "fe80::1",
      "febf::1",
    ]) {
      expect(isPublicAddress(host), host).toBe(false);
    }
  });

  it("refuses multicast, reserved and broadcast addresses", () => {
    for (const host of [
      "224.0.0.1",
      "239.255.255.250",
      "240.0.0.1",
      "255.255.255.255",
      "ff02::1",
      "ff0e::1",
      "::ffff:224.0.0.1",
      "::ffff:e000:1", // 224.0.0.1
      "::ffff:255.255.255.255",
      "::ffff:ffff:ffff", // 255.255.255.255
    ]) {
      expect(isPublicAddress(host), host).toBe(false);
    }
  });

  it("refuses IPv4-mapped addresses in dotted and hex form alike", () => {
    for (const host of [
      "::ffff:127.0.0.1",
      "::ffff:7f00:1", // 127.0.0.1
      "::ffff:10.0.0.1",
      "::ffff:a00:1", // 10.0.0.1
      "::ffff:192.168.1.1",
      "::ffff:c0a8:101", // 192.168.1.1
      "::ffff:169.254.169.254",
      "::ffff:a9fe:a9fe", // 169.254.169.254
      "::ffff:172.16.0.1",
      "::ffff:ac10:1", // 172.16.0.1
      "::ffff:0:0", // 0.0.0.0
    ]) {
      expect(isPublicAddress(host), host).toBe(false);
    }
  });

  it("accepts public unicast literals", () => {
    for (const host of [
      "8.8.8.8",
      "172.32.0.1",
      "172.15.0.1",
      "100.63.255.255",
      "100.128.0.0",
      "223.255.255.255", // last address before multicast
      "2606:4700::1111",
      "[2606:4700::1111]",
      "::ffff:8.8.8.8",
      "::ffff:808:808", // 8.8.8.8
      "fec0::1", // not fe80::/10
    ]) {
      expect(isPublicAddress(host), host).toBe(true);
    }
  });

  it("refuses anything that is not an address", () => {
    expect(isPublicAddress("localhost")).toBe(false);
    expect(isPublicAddress("")).toBe(false);
  });
});

describe("resolvePublicAddress", () => {
  it("returns a public literal unchanged and refuses a private one", async () => {
    expect(await resolvePublicAddress("8.8.8.8")).toBe("8.8.8.8");
    expect(await resolvePublicAddress("[2606:4700::1111]")).toBe(
      "2606:4700::1111",
    );
    expect(await resolvePublicAddress("127.0.0.1")).toBeUndefined();
    expect(await resolvePublicAddress("::ffff:7f00:1")).toBeUndefined();
  });

  it("refuses a name that resolves to a non-public address, and one that does not resolve", async () => {
    expect(await resolvePublicAddress("localhost")).toBeUndefined();
    expect(await resolvesToPublicAddress("localhost")).toBe(false);
    expect(
      await resolvePublicAddress("does-not-exist.invalid"),
    ).toBeUndefined();
  });
});

describe("fetchPinned", () => {
  it("connects to the given address, sends the URL's host, and does not follow redirects", async () => {
    let seenHost = "";
    const server = createServer((req, res) => {
      seenHost = req.headers.host ?? "";
      if (req.url === "/redirect") {
        res.writeHead(302, { location: "/elsewhere" });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "image/png" });
      res.end("png-bytes");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      // The URL names a host that does NOT resolve to our server; the pinned
      // address is what gets connected.
      const url = new URL(`http://images.example.invalid:${port}/a.png`);
      const res = await fetchPinned(url, "127.0.0.1");
      expect(res.status).toBe(200);
      expect(res.body.toString()).toBe("png-bytes");
      expect(res.headers["content-type"]).toBe("image/png");
      expect(seenHost).toBe(`images.example.invalid:${port}`);

      const redirected = await fetchPinned(
        new URL(`http://images.example.invalid:${port}/redirect`),
        "127.0.0.1",
      );
      expect(redirected.status).toBe(302);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
