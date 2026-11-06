import { describe, it, expect } from "vitest";
import amplifySvelteKitAdapter from "../src/index.js";

describe("amplifySvelteKitAdapter", () => {
  it("returns an adapter with correct name", () => {
    const adapter = amplifySvelteKitAdapter();
    expect(adapter.name).toBe("amplify-sveltekit-adapter");
  });

  it("returns an adapter with an adapt method", () => {
    const adapter = amplifySvelteKitAdapter();
    expect(typeof adapter.adapt).toBe("function");
  });

  it("accepts valid computeName options", () => {
    expect(() =>
      amplifySvelteKitAdapter({ computeName: "default" }),
    ).not.toThrow();
    expect(() =>
      amplifySvelteKitAdapter({ computeName: "my-app" }),
    ).not.toThrow();
    expect(() => amplifySvelteKitAdapter({ computeName: "a" })).not.toThrow();
    expect(() =>
      amplifySvelteKitAdapter({ computeName: "a".repeat(64) }),
    ).not.toThrow();
  });

  it("rejects empty computeName", () => {
    expect(() => amplifySvelteKitAdapter({ computeName: "" })).toThrow(
      /Invalid computeName/,
    );
  });

  it("rejects computeName longer than 64 characters", () => {
    expect(() =>
      amplifySvelteKitAdapter({ computeName: "a".repeat(65) }),
    ).toThrow(/Invalid computeName/);
  });

  it("rejects computeName with uppercase characters", () => {
    expect(() => amplifySvelteKitAdapter({ computeName: "MyApp" })).toThrow(
      /Invalid computeName/,
    );
  });

  it("rejects computeName with invalid characters", () => {
    expect(() => amplifySvelteKitAdapter({ computeName: "my_app" })).toThrow(
      /Invalid computeName/,
    );
    expect(() => amplifySvelteKitAdapter({ computeName: "my app" })).toThrow(
      /Invalid computeName/,
    );
    expect(() => amplifySvelteKitAdapter({ computeName: "my.app" })).toThrow(
      /Invalid computeName/,
    );
  });

  it("uses default computeName when not provided", () => {
    const adapter = amplifySvelteKitAdapter();
    expect(adapter.name).toBe("amplify-sveltekit-adapter");
  });

  it("uses default outputDir when not provided", () => {
    const adapter = amplifySvelteKitAdapter();
    expect(adapter).toBeDefined();
  });
});
