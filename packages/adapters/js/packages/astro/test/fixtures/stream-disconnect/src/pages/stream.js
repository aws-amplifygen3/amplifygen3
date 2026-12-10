import { states } from "../lib/state.js";

export async function GET({ url }) {
  const mode = url.searchParams.get("mode");
  const state = { produced: 0, cancelled: 0, completed: false };
  states.set(url.searchParams.get("id"), state);
  const encoder = new TextEncoder();
  let timer;
  let first;
  const body = new ReadableStream({
    start(controller) {
      const emit = () => {
        state.produced++;
        controller.enqueue(encoder.encode(`data: ${state.produced}\n\n`));
        // Bound the diagnostic producer even if cancellation is broken.
        if (state.produced === (mode === "complete" ? 8 : 100)) {
          clearInterval(timer);
          state.completed = true;
          controller.close();
        }
      };
      if (mode === "pending") {
        first = setTimeout(() => {
          emit();
          timer = setInterval(emit, 20);
        }, 1000);
      } else {
        timer = setInterval(emit, 20);
      }
    },
    cancel() {
      clearTimeout(first);
      clearInterval(timer);
      state.cancelled++;
      if (mode === "reject") throw new Error("producer cleanup failed");
    },
  });
  if (mode === "late") await new Promise((resolve) => setTimeout(resolve, 300));
  const headers = new Headers({ "content-type": "text/event-stream" });
  headers.append("set-cookie", "first=1; Path=/");
  headers.append("set-cookie", "second=2; Path=/");
  return new Response(body, { status: 202, headers });
}

export function HEAD() {
  return new Response(null, { status: 204 });
}
