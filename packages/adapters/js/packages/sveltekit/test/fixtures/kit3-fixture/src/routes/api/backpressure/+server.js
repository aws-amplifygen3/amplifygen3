export function GET({ request, url }) {
  globalThis.streamTestStates ??= new Map();
  const state = {
    produced: 0,
    cancelled: false,
    aborted: request.signal.aborted,
    completed: false,
  };
  globalThis.streamTestStates.set(url.searchParams.get("id"), state);
  request.signal.addEventListener(
    "abort",
    () => {
      state.aborted = true;
    },
    { once: true },
  );
  const limit = url.searchParams.has("complete") ? 16 : 512;
  const headers = new Headers({ "content-type": "application/octet-stream" });
  headers.append("set-cookie", "first=one; Path=/");
  headers.append("set-cookie", "second=two; Path=/");
  return new Response(
    new ReadableStream({
      pull(controller) {
        if (state.produced === limit) {
          state.completed = true;
          controller.close();
          return;
        }
        const chunk = new Uint8Array(65536).fill(state.produced % 251);
        state.produced++;
        controller.enqueue(chunk);
      },
      cancel() {
        state.cancelled = true;
        if (url.searchParams.has("reject"))
          return Promise.reject(new Error("cleanup rejected"));
      },
    }),
    { status: 202, headers },
  );
}
