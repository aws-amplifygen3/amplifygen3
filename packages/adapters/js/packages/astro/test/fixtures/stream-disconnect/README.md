# Streaming response cancellation

This minimal SSR app exercises Astro's legacy (5) and current (6/7) server
entrypoints. `astro-stream-disconnect.mjs` tests the packed adapter's emitted
compute directly. CI installs each matrix's Astro version. The hosting
emulator's proxy does not propagate client disconnects, so it cannot establish
whether the compute cancels correctly.

The checker disconnects after the first chunk, before the first chunk, while
the endpoint is preparing a response, and with a rejecting producer cleanup.
The stats endpoint measures producer cancellation and continued generation.
Normal completion checks all events, status and separate cookies; HEAD has an
explicit bodyless response. Producers are bounded even on the broken runtime.

After building the adapter workspace and this fixture with its packed adapter:

```sh
node /path/to/adapters/js/scripts/output-tests/astro-stream-disconnect.mjs .amplify
```

On the baseline, the cancellation checks fail while normal completion and HEAD
pass. This is a local HTTP integration test, not an AWS deployment test.
