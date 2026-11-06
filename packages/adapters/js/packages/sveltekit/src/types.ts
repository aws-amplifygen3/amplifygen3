export interface AmplifySvelteKitAdapterOptions {
  computeName?: string;
  outputDir?: string;
}

export interface SvelteKitRouteInfo {
  id: string;
  prerendered: boolean;
  pattern: string;
}
