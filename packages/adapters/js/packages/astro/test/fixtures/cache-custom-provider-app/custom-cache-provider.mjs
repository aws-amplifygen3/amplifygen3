/**
 * A minimal customer-supplied CDN-style cache provider.
 *
 * Its only purpose in the fixtures is to be a pre-existing `cache.provider`
 * (configured in astro.config.mjs) so integration tests can assert that the
 * Amplify adapter detects it and does NOT replace it with the Amplify provider.
 *
 * Default-exports a CacheProviderFactory returning a provider with a unique
 * `name`, `setHeaders`, and `invalidate` (CDN-style: no `onRequest`).
 */
export default function customCacheProvider() {
  return {
    name: "customer-custom-provider",
    setHeaders() {
      // no-op: this fixture provider intentionally emits no headers.
    },
    invalidate() {
      // no-op: this fixture provider intentionally performs no invalidation.
    },
  };
}
