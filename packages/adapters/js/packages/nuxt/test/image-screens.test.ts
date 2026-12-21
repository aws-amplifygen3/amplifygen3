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
const defaults = { sm: 640, md: 768, lg: 1024, xl: 1280, xxl: 1536 };

describe("resolved image screen widths", () => {
  it.each([
    [undefined, [320, 640, 768, 1024, 1280, 1536]],
    [{}, [320, 640, 768, 1024, 1280, 1536]],
    [{ small: 320, large: 640, wide: 1024 }, [320, 640, 768, 1024, 1280, 1536]],
    [{ sm: 500, icon: 40, duplicate: 500 }, [40, 500, 768, 1024, 1280, 1536]],
  ])("publishes resolved screens for %j", async (screens, expected) => {
    const resolved = { ...defaults, ...screens };
    installModule.mockImplementation(async (_name, options) => {
      await options.providers.amplify.setup?.({}, { screens: resolved });
    });
    const hooks: Record<string, (...args: unknown[]) => void> = {};
    await setup(
      {},
      {
        options: { image: { screens } },
        hook: (name: string, callback: (...args: unknown[]) => void) => {
          hooks[name] = callback;
        },
      },
    );
    const nitro: { amplify?: { image: { sizes: number[] } } } = {};
    hooks["nitro:config"](nitro);
    expect(nitro.amplify?.image.sizes).toEqual(expected);
    expect(
      Object.values(resolved).every((width) =>
        nitro.amplify?.image.sizes.includes(width),
      ),
    ).toBe(true);
    if (screens) expect(screens).not.toHaveProperty("xl");
  });
});
