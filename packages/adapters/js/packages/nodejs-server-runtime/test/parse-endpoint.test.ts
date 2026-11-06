import { describe, it, expect } from "vitest";
import { parseEndpoint } from "../src/parse-endpoint.js";

function randomHostChar(): string {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789.-";
  return chars[Math.floor(Math.random() * chars.length)];
}

function randomHost(): string {
  const len = 1 + Math.floor(Math.random() * 30);
  let host = "abcdefghijklmnopqrstuvwxyz"[Math.floor(Math.random() * 26)];
  for (let i = 1; i < len; i++) {
    host += randomHostChar();
  }
  return host;
}

function randomPort(): number {
  return 1 + Math.floor(Math.random() * 65535);
}

describe("parseEndpoint", () => {
  /**
   * Endpoint parsing round trip
   */
  describe("Property 3: valid host:port round trip", () => {
    it("parses 100 random valid host:port strings correctly", () => {
      for (let i = 0; i < 100; i++) {
        const host = randomHost();
        const port = randomPort();
        const result = parseEndpoint(`${host}:${port}`);
        expect(result.host).toBe(host);
        expect(result.port).toBe(port);
      }
    });
  });

  /**
   * Invalid endpoint rejection
   */
  describe("Property 4: invalid endpoint rejection", () => {
    const invalidInputs = [
      "noport",
      "host:",
      ":3000",
      "host:0",
      "host:65536",
      "host:-1",
      "host:abc",
      "host:3.14",
      "::",
    ];

    it.each(invalidInputs)("throws for invalid input: %j", (input) => {
      expect(() => parseEndpoint(input)).toThrow();
    });

    it("rejects 100 random non-host:port strings", () => {
      for (let i = 0; i < 100; i++) {
        const bad = Array.from({ length: Math.floor(Math.random() * 20) }, () =>
          String.fromCharCode(32 + Math.floor(Math.random() * 95)),
        ).join("");

        const lastColon = bad.lastIndexOf(":");
        if (lastColon < 0) {
          if (bad === "" || bad === undefined) continue;
          expect(() => parseEndpoint(bad)).toThrow();
          continue;
        }

        const host = bad.slice(0, lastColon);
        const portStr = bad.slice(lastColon + 1);
        const port = Number(portStr);

        if (
          host.length === 0 ||
          !Number.isInteger(port) ||
          port < 1 ||
          port > 65535
        ) {
          expect(() => parseEndpoint(bad)).toThrow();
        }
      }
    });
  });

  describe("defaults", () => {
    it("returns localhost:3000 when envValue is undefined", () => {
      expect(parseEndpoint(undefined)).toEqual({
        host: "localhost",
        port: 3000,
      });
    });

    it("returns localhost:3000 when envValue is empty string", () => {
      expect(parseEndpoint("")).toEqual({ host: "localhost", port: 3000 });
    });
  });

  describe("specific valid cases", () => {
    it("parses 0.0.0.0:8080", () => {
      expect(parseEndpoint("0.0.0.0:8080")).toEqual({
        host: "0.0.0.0",
        port: 8080,
      });
    });

    it("parses localhost:3000", () => {
      expect(parseEndpoint("localhost:3000")).toEqual({
        host: "localhost",
        port: 3000,
      });
    });

    it("parses boundary port 1", () => {
      expect(parseEndpoint("host:1")).toEqual({ host: "host", port: 1 });
    });

    it("parses boundary port 65535", () => {
      expect(parseEndpoint("host:65535")).toEqual({
        host: "host",
        port: 65535,
      });
    });
  });
});
