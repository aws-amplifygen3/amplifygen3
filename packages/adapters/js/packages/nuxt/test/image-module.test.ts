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

describe("image module app base", () => {
  it.each([
    ["/", undefined, "/_ipx"],
    ["/docs/", undefined, "/docs/_ipx"],
    ["/a/b/", undefined, "/a/b/_ipx"],
    ["/docs/", "/custom-optimizer", "/custom-optimizer"],
  ])(
    "passes app base %s independently of endpoint %s",
    async (appBaseURL, baseURL, endpoint) => {
      installModule.mockClear();
      await setup(
        { baseURL },
        {
          options: { app: { baseURL: appBaseURL } },
          hook: vi.fn(),
        },
      );
      expect(installModule).toHaveBeenCalledWith(
        "@nuxt/image",
        expect.objectContaining({
          providers: expect.objectContaining({
            amplify: expect.objectContaining({
              options: { baseURL: endpoint, appBaseURL },
            }),
          }),
        }),
      );
    },
  );
});
