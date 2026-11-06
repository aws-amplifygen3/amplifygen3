declare module "@nuxt/kit" {
  interface NuxtModuleMeta {
    name?: string;
    configKey?: string;
    version?: string;
    compatibility?: Record<string, unknown>;
  }

  interface Nuxt {
    options: {
      image?: {
        provider?: string;
        providers?: Record<string, unknown>;
        screens?: Record<string, number>;
        format?: string[];
        [key: string]: unknown;
      };
      nitro?: Record<string, unknown>;
      [key: string]: unknown;
    };
    hook(name: string, fn: (...args: unknown[]) => void | Promise<void>): void;
  }

  interface Resolver {
    resolve(...path: string[]): string;
    resolvePath(...path: string[]): Promise<string>;
  }

  interface ModuleDefinition<T> {
    meta?: NuxtModuleMeta;
    defaults?: T | ((nuxt: Nuxt) => T);
    setup?: (options: T, nuxt: Nuxt) => void | Promise<void>;
  }

  export function createResolver(base: string | URL): Resolver;

  export function installModule(
    name: string,
    options?: Record<string, unknown>,
  ): Promise<void>;

  export function defineNuxtModule<T = Record<string, unknown>>(
    definition: ModuleDefinition<T>,
  ): unknown;
}
