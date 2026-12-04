import http from "node:http";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { waitForReady } from "../src/health-check.js";

describe("readiness deadline", () => {
  let requests: Array<
    EventEmitter & {
      destroy: ReturnType<typeof vi.fn>;
      setTimeout: ReturnType<typeof vi.fn>;
    }
  >;
  let respond: (response: http.IncomingMessage) => void;

  beforeEach(() => {
    vi.useFakeTimers({
      toFake: ["Date", "setTimeout", "clearTimeout", "performance"],
    });
    requests = [];
    vi.spyOn(http, "get").mockImplementation(((
      _options: unknown,
      callback: typeof respond,
    ) => {
      respond = callback;
      const request = Object.assign(new EventEmitter(), {
        setTimeout: vi.fn(),
        destroy: vi.fn(() => {
          request.emit("error", new Error("closed"));
        }),
      });
      requests.push(request);
      return request;
    }) as typeof http.get);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const response = () =>
    ({ resume: vi.fn() }) as unknown as http.IncomingMessage;
  const observe = (promise: Promise<void>) =>
    promise.then(
      () => "ready",
      () => "timeout",
    );

  it("bounds an in-flight request and destroys it at the total deadline", async () => {
    const result = observe(waitForReady("localhost", 3000, 100));
    await vi.advanceTimersByTimeAsync(99);
    expect(requests[0].destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe("timeout");
    expect(requests[0].destroy).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses a response delivered after the deadline before the timer callback runs", async () => {
    const start = performance.now();
    const wallStart = Date.now();
    const result = observe(waitForReady("localhost", 3000, 100));
    vi.setSystemTime(wallStart + 100);
    vi.spyOn(performance, "now").mockReturnValue(start + 100);
    respond(response());
    expect(await result).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up after success and ignores later socket errors", async () => {
    const result = observe(waitForReady("localhost", 3000, 100));
    respond(response());
    expect(await result).toBe("ready");
    expect(requests[0].setTimeout).toHaveBeenCalledWith(0);
    expect(requests[0].destroy).not.toHaveBeenCalled();
    requests[0].emit("timeout");
    requests[0].emit("error", new Error("late error"));
    await vi.advanceTimersByTimeAsync(500);
    expect(requests[0].destroy).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cancels a pending retry when the deadline arrives", async () => {
    const result = observe(waitForReady("localhost", 3000, 100));
    await vi.advanceTimersByTimeAsync(80);
    requests[0].emit("error", new Error("refused"));
    await vi.advanceTimersByTimeAsync(20);
    expect(await result).toBe("timeout");
    await vi.advanceTimersByTimeAsync(100);
    expect(requests).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("retries a refused connection and succeeds within the deadline", async () => {
    const result = observe(waitForReady("localhost", 3000, 250));
    requests[0].emit("error", new Error("refused"));
    await vi.advanceTimersByTimeAsync(100);
    expect(requests).toHaveLength(2);
    respond(response());
    expect(await result).toBe("ready");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("can retry a socket timeout while the overall deadline remains", async () => {
    const result = observe(waitForReady("localhost", 3000, 3000));
    await vi.advanceTimersByTimeAsync(2000);
    requests[0].emit("timeout");
    await vi.advanceTimersByTimeAsync(100);
    expect(requests).toHaveLength(2);
    respond(response());
    expect(await result).toBe("ready");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not overflow the timer for a long configured deadline", async () => {
    const result = observe(waitForReady("localhost", 3000, 2_147_483_747));
    await vi.advanceTimersByTimeAsync(2_147_483_647);
    expect(requests[0].destroy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not send a request when no startup time remains", async () => {
    expect(await observe(waitForReady("localhost", 3000, 0))).toBe("timeout");
    expect(requests).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("cleans up the deadline if constructing the request throws", async () => {
    vi.mocked(http.get).mockImplementationOnce(() => {
      throw new Error("invalid host");
    });
    await expect(waitForReady("localhost", 3000, 100)).rejects.toThrow(
      "invalid host",
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the elapsed-time deadline when the wall clock moves backward", async () => {
    const result = observe(waitForReady("localhost", 3000, 100));
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() - 400);
    await vi.advanceTimersByTimeAsync(100);
    expect(await result).toBe("timeout");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts an on-time response when the wall clock moves forward", async () => {
    const result = observe(waitForReady("localhost", 3000, 100));
    const now = Date.now.bind(Date);
    vi.spyOn(Date, "now").mockImplementation(() => now() + 400);
    await vi.advanceTimersByTimeAsync(70);
    respond(response());
    expect(await result).toBe("ready");
    expect(vi.getTimerCount()).toBe(0);
  });
});
