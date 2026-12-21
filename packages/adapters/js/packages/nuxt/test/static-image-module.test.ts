import { describe, expect, it, vi } from "vitest";

const { installModule } = vi.hoisted(() => ({ installModule: vi.fn() }));
vi.mock("@nuxt/kit", () => ({
  defineNuxtModule: (module: unknown) => module,
  createResolver: () => ({ resolve: (path: string) => path }),
  installModule,
}));
import imageModule from "../src/module.js";

const setup = (
  imageModule as unknown as {
    setup: (options: Record<string, unknown>, nuxt: unknown) => Promise<void>;
  }
).setup;

describe("static image module", () => {
  it.each([{ _generate: true }, { nitro: { static: true } }])(
    "keeps native image generation for %j",
    async (build) => {
      installModule.mockClear();
      const image = { screens: { icon: 40 }, ipx: { baseURL: "/pictures" } };
      const hook = vi.fn();
      await setup({}, { options: { ...build, image }, hook });
      expect(installModule).toHaveBeenCalledWith("@nuxt/image", image);
      expect(hook).not.toHaveBeenCalled();
      expect(image).not.toHaveProperty("provider");
    },
  );
  it("keeps the Amplify provider for SSR", async () => {
    installModule.mockClear();
    const hook = vi.fn();
    await setup(
      {},
      { options: { _generate: false, nitro: { static: false } }, hook },
    );
    expect(installModule).toHaveBeenCalledWith(
      "@nuxt/image",
      expect.objectContaining({ provider: "amplify" }),
    );
    expect(hook).toHaveBeenCalledWith("nitro:config", expect.any(Function));
  });
  it.each([
    [{ enabled: false }, {}],
    [{}, { provider: "cloudinary" }],
  ])(
    "keeps opt-out and custom providers unchanged: %j",
    async (options, image) => {
      installModule.mockClear();
      const hook = vi.fn();
      await setup(options, { options: { _generate: true, image }, hook });
      expect(installModule).not.toHaveBeenCalled();
      expect(hook).not.toHaveBeenCalled();
    },
  );
});
