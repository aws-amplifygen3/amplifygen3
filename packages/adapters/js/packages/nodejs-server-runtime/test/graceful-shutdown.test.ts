import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { gracefulShutdown, _clearRegisteredServers } from "../src/shutdown.js";

beforeEach(() => {
  // Also resets the module-level shuttingDown flag between tests.
  _clearRegisteredServers();
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("gracefulShutdown", () => {
  it("is re-entrant: a repeat call during the drain neither exits early nor resets the deadline", () => {
    // The SIGTERM listener stays installed (lifecycle.ts uses `on`, not
    // `once`), so a platform that re-signals during spindown invokes this
    // again. The repeat MUST be a no-op: exactly one exit(0) at the FIRST
    // call's deadline.
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);

    gracefulShutdown(500);
    vi.advanceTimersByTime(100);
    gracefulShutdown(500); // second SIGTERM 100ms into the drain

    // The repeat must not have armed a second 500ms timer.
    vi.advanceTimersByTime(400); // t=500ms: first deadline fires
    expect(exitSpy).toHaveBeenCalledTimes(1);
    expect(exitSpy).toHaveBeenCalledWith(0);

    vi.advanceTimersByTime(200); // t=700ms: would-be second deadline
    expect(exitSpy).toHaveBeenCalledTimes(1);
  });

  it("exits with code 0 after grace period", () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);

    gracefulShutdown(5000);

    expect(exitSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(5000);

    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it("logs completion message after grace period", () => {
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    vi.spyOn(process, "exit").mockImplementation(() => undefined as never);

    gracefulShutdown(3000);
    vi.advanceTimersByTime(3000);

    const output = stdoutSpy.mock.calls.map((c) => c[0]).join("");
    expect(output).toContain("Shutdown complete");
    expect(output).toContain("3000ms");
  });

  it("does not exit before grace period expires", () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);

    gracefulShutdown(5000);

    vi.advanceTimersByTime(4999);
    expect(exitSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it("respects different grace period values", () => {
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);

    gracefulShutdown(100);

    vi.advanceTimersByTime(99);
    expect(exitSpy).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  // Property 8: Graceful shutdown respects grace period
  // Graceful shutdown respects grace period
  it("Property 8: does not exit before grace period and exits after, for various values", () => {
    const gracePeriods = [50, 100, 500, 1000, 2500, 5000, 10000];

    for (const gracePeriodMs of gracePeriods) {
      vi.restoreAllMocks();
      // Each iteration simulates a fresh process; reset the re-entrancy
      // flag (repeat calls within one shutdown are deliberately no-ops).
      _clearRegisteredServers();

      const stdoutSpy = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      const exitSpy = vi
        .spyOn(process, "exit")
        .mockImplementation(() => undefined as never);

      gracefulShutdown(gracePeriodMs);

      // Should not have exited yet
      vi.advanceTimersByTime(gracePeriodMs - 1);
      expect(exitSpy).not.toHaveBeenCalled();

      // Should exit after grace period
      vi.advanceTimersByTime(1);
      expect(exitSpy).toHaveBeenCalledWith(0);

      // Should log completion message with grace period value
      const output = stdoutSpy.mock.calls.map((c) => c[0]).join("");
      expect(output).toContain("Shutdown complete");
      expect(output).toContain(`${gracePeriodMs}ms`);
    }
  });

  // Test for custom prefix
  it("uses custom prefix when provided", () => {
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);

    gracefulShutdown(1000, "[next.js]");
    vi.advanceTimersByTime(1000);

    const output = stdoutSpy.mock.calls.map((c) => c[0]).join("");
    expect(output).toContain("[next.js]");
    expect(output).toContain("Shutdown complete");

    exitSpy.mockRestore();
  });

  it("uses default [server] prefix when no prefix is provided", () => {
    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);

    gracefulShutdown(1000);
    vi.advanceTimersByTime(1000);

    const output = stdoutSpy.mock.calls.map((c) => c[0]).join("");
    expect(output).toContain("[server]");
    expect(output).not.toContain("[next.js]");

    exitSpy.mockRestore();
  });
});

describe("gracefulShutdown — server drain", () => {
  // These tests need real timers (setImmediate semantics) because server.close()
  // callbacks run on the event loop; fake timers break that. Import lazily so
  // we don't share state with the fake-timer suites above.
  it("closes registered servers and exits with 'drained' log when all close", async () => {
    vi.useRealTimers();

    const {
      registerShutdownServer,
      gracefulShutdown,
      _clearRegisteredServers,
    } = await import("../src/shutdown.js");
    _clearRegisteredServers();

    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);

    // Fake server whose close() invokes its callback immediately.
    const closeMock = vi.fn((cb?: (err?: Error) => void) => {
      cb?.();
    });
    registerShutdownServer({ close: closeMock });

    gracefulShutdown(10_000);

    // Give the microtask/close callback a tick to fire.
    await new Promise((r) => setImmediate(r));

    expect(closeMock).toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
    const output = stdoutSpy.mock.calls.map((c) => c[0]).join("");
    expect(output).toContain("Shutdown complete after draining in-flight");
  });

  it("exits with 'timeout' log when close() never calls back", async () => {
    vi.useRealTimers();

    const {
      registerShutdownServer,
      gracefulShutdown,
      _clearRegisteredServers,
    } = await import("../src/shutdown.js");
    _clearRegisteredServers();

    const stdoutSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);

    // close() never invokes its callback, simulating a hung connection.
    registerShutdownServer({ close: vi.fn() });

    gracefulShutdown(50);

    await new Promise((r) => setTimeout(r, 80));

    expect(exitSpy).toHaveBeenCalledWith(0);
    const output = stdoutSpy.mock.calls.map((c) => c[0]).join("");
    expect(output).toContain("Shutdown complete after 50ms grace period");
  });

  it("still exits after grace period when no servers registered (SSR parity)", async () => {
    vi.useRealTimers();

    const { gracefulShutdown, _clearRegisteredServers } =
      await import("../src/shutdown.js");
    _clearRegisteredServers();

    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);

    gracefulShutdown(50);

    await new Promise((r) => setTimeout(r, 80));

    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});
