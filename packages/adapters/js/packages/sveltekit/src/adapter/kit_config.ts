import type { Builder } from "@sveltejs/kit";

/**
 * The parts of SvelteKit's resolved configuration this adapter reads, at the
 * place each SvelteKit major puts them.
 *
 * SvelteKit 3 hands adapters the kit configuration itself (`config.paths`,
 * `config.appDir`, …) and keeps `config.kit` only as a getter that warns once
 * (`adapter_config_kit_deprecated`) and returns the same object. SvelteKit 2
 * hands over the whole user config, with the kit configuration under
 * `config.kit`. Reading `paths` tells the two apart without touching the
 * deprecated getter on 3.
 */
export interface KitConfig {
  appDir: string;
  paths: { base: string };
  files: { assets: string };
}

export function kitConfig(builder: Builder): KitConfig {
  const config = builder.config as unknown as
    (KitConfig & { kit?: undefined }) | { kit: KitConfig; paths?: undefined };
  return config.paths !== undefined ? config : config.kit;
}
