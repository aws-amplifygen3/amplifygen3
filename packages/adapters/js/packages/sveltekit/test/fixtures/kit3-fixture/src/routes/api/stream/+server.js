export function GET({ request, url }) {
  globalThis.streamTestStates ??= new Map();
  const state = {
    produced: 0,
    cancelled: false,
    aborted: request.signal.aborted,
  };
  globalThis.streamTestStates.set(url.searchParams.get("id"), state);
  request.signal.addEventListener("abort", () => {
    state.aborted = true;
  });
  const limit = url.searchParams.has("complete") ? 3 : 100;
  let timer;
  return new Response(
    new ReadableStream({
      start(controller) {
        timer = setInterval(() => {
          state.produced++;
          controller.enqueue(new TextEncoder().encode("chunk\n"));
          if (state.produced === limit) {
            clearInterval(timer);
            controller.close();
          }
        }, 10);
      },
      cancel() {
        state.cancelled = true;
        clearInterval(timer);
      },
    }),
    { headers: { "content-type": "text/plain" } },
  );
}
