import { describe, it, expect } from "vitest";
import providerSetup, {
  getImage,
  validateDomains,
} from "../src/runtime/image-provider.js";

function parse(url: string) {
  const parsed = new URL(url, "http://localhost");
  return { path: parsed.pathname, params: parsed.searchParams };
}

describe("amplify image provider", () => {
  it("emits the optimizer's query-string contract (url + width)", () => {
    const { path, params } = parse(
      getImage("/images/mountain.jpg", { modifiers: { width: 640 } }).url,
    );

    expect(path).toBe("/_ipx");
    expect(params.get("url")).toBe("/images/mountain.jpg");
    expect(params.get("w")).toBe("640");
  });

  it("defaults the base path to /_ipx and honors a custom baseURL", () => {
    const custom = getImage("/a.png", {
      modifiers: { width: 640 },
      baseURL: "/_image",
    });
    expect(parse(custom.url).path).toBe("/_image");
  });

  describe("local sources under app.baseURL", () => {
    it.each([
      ["/docs/", "/sample.png", "/docs/sample.png"],
      ["/docs", "sample.png", "/docs/sample.png"],
      [
        "/a/b/",
        "/images/my photo.png?x=1#preview",
        "/a/b/images/my photo.png?x=1#preview",
      ],
      ["/docs/", "/docs/sample.png", "/docs/sample.png"],
      ["/docs/", "/docs-other/sample.png", "/docs/docs-other/sample.png"],
      ["/docs/", "/images/%E7%8C%AB.png", "/docs/images/%E7%8C%AB.png"],
      ["/", "/sample.png", "/sample.png"],
      [
        "/docs/",
        "https://images.example.com/a.png?x=1",
        "https://images.example.com/a.png?x=1",
      ],
      ["/docs/", "//images.example.com/a.png", "//images.example.com/a.png"],
      ["/docs/", "data:image/png;base64,AA==", "data:image/png;base64,AA=="],
    ])("resolves %s + %s to %s", (appBaseURL, src, expected) => {
      const { path, params } = parse(
        getImage(src, {
          appBaseURL,
          baseURL: "/custom-optimizer",
          modifiers: { width: 640 },
        }).url,
      );
      expect(path).toBe("/custom-optimizer");
      expect(params.get("url")).toBe(expected);
    });
  });

  it("maps format (jpg -> jpeg), quality, height and fit modifiers", () => {
    const { params } = parse(
      getImage("/a.png", {
        modifiers: {
          width: 1024,
          format: "jpg",
          quality: 75,
          height: 512,
          fit: "cover",
        },
      }).url,
    );

    expect(params.get("format")).toBe("jpeg");
    expect(params.get("q")).toBe("75");
    expect(params.get("h")).toBe("512");
    expect(params.get("fit")).toBe("cover");
  });

  it("passes webp/avif formats through unchanged", () => {
    expect(
      parse(
        getImage("/a.png", { modifiers: { width: 640, format: "webp" } }).url,
      ).params.get("format"),
    ).toBe("webp");
    expect(
      parse(
        getImage("/a.png", { modifiers: { width: 640, format: "avif" } }).url,
      ).params.get("format"),
    ).toBe("avif");
  });

  it("omits optional params when the modifiers are absent", () => {
    const { params } = parse(
      getImage("/a.png", { modifiers: { width: 640 } }).url,
    );
    expect(params.has("format")).toBe(false);
    expect(params.has("q")).toBe(false);
    expect(params.has("h")).toBe(false);
    expect(params.has("fit")).toBe(false);
  });

  describe("width snapping", () => {
    const screens = { sm: 640, md: 768, lg: 1024, xl: 1280 };

    it("rounds a requested width up to the next configured screen", () => {
      const { params } = parse(
        getImage(
          "/a.png",
          { modifiers: { width: 700 } },
          { options: { screens } },
        ).url,
      );
      expect(params.get("w")).toBe("768");
    });

    it("keeps a width that already matches a configured screen", () => {
      const { params } = parse(
        getImage(
          "/a.png",
          { modifiers: { width: 1024 } },
          { options: { screens } },
        ).url,
      );
      expect(params.get("w")).toBe("1024");
    });

    it("falls back to the largest screen when width is missing", () => {
      const { params } = parse(
        getImage("/a.png", { modifiers: {} }, { options: { screens } }).url,
      );
      expect(params.get("w")).toBe("1280");
    });

    it("clamps an oversized width down to the largest screen", () => {
      const { params } = parse(
        getImage(
          "/a.png",
          { modifiers: { width: 5000 } },
          { options: { screens } },
        ).url,
      );
      expect(params.get("w")).toBe("1280");
    });

    it("uses the default size allowlist when no screens are configured", () => {
      const { params } = parse(
        getImage("/a.png", { modifiers: { width: 800 } }).url,
      );
      // Default sizes: [320, 640, 768, 1024, 1280, 1536] -> 800 rounds up to 1024
      expect(params.get("w")).toBe("1024");
    });
  });

  it("URL-encodes the source path so the optimizer can decode it", () => {
    const { params } = parse(
      getImage("/images/my photo.png", { modifiers: { width: 640 } }).url,
    );
    expect(params.get("url")).toBe("/images/my photo.png");
  });

  describe("@nuxt/image compatibility surface", () => {
    it("exposes a default provider thunk resolving to getImage (v2)", () => {
      expect(typeof providerSetup).toBe("function");
      const resolved = providerSetup();
      expect(typeof resolved.getImage).toBe("function");
      expect(
        parse(resolved.getImage("/a.png", { modifiers: { width: 640 } }).url)
          .path,
      ).toBe("/_ipx");
    });

    it("exposes validateDomains for the provider contract", () => {
      expect(validateDomains).toBe(false);
    });
  });
});
