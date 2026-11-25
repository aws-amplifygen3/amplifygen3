import { afterEach, describe, expect, it, vi } from "vitest";
import renderErrorLogger, {
  formatRenderError,
  shouldLogRenderError,
} from "../src/runtime/render-error-logger";

describe("shouldLogRenderError", () => {
  it("logs a handled 500, the shape a page render failure takes", () => {
    expect(shouldLogRenderError({ statusCode: 500, unhandled: false })).toBe(
      true,
    );
  });

  it("logs any other 5xx", () => {
    expect(shouldLogRenderError({ statusCode: 503 })).toBe(true);
    expect(shouldLogRenderError({ status: 502 })).toBe(true);
  });

  it("treats an error without a status as a 500", () => {
    expect(shouldLogRenderError(new Error("boom"))).toBe(true);
    expect(shouldLogRenderError({})).toBe(true);
  });

  it("leaves unhandled and fatal errors to the framework's own handler", () => {
    expect(shouldLogRenderError({ statusCode: 500, unhandled: true })).toBe(
      false,
    );
    expect(shouldLogRenderError({ statusCode: 500, fatal: true })).toBe(false);
  });

  it("ignores client errors", () => {
    expect(shouldLogRenderError({ statusCode: 404 })).toBe(false);
    expect(shouldLogRenderError({ statusCode: 401 })).toBe(false);
    expect(shouldLogRenderError({ statusCode: 302 })).toBe(false);
  });

  it("ignores values that are not errors", () => {
    expect(shouldLogRenderError(undefined)).toBe(false);
    expect(shouldLogRenderError("oops")).toBe(false);
  });
});

describe("formatRenderError", () => {
  it("names the request and the status", () => {
    expect(
      formatRenderError(
        { statusCode: 500 },
        { method: "GET", path: "/report?empty=1" },
      ),
    ).toBe("[render error] [GET] /report?empty=1 -> 500");
  });

  it("copes with a missing event", () => {
    expect(formatRenderError({ status: 502 }, undefined)).toBe(
      "[render error] [-] - -> 502",
    );
  });
});

describe("renderErrorLogger plugin", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function nitroAppWithHooks() {
    const handlers: Record<string, Array<(...args: unknown[]) => void>> = {};
    return {
      app: {
        hooks: {
          hook(name: string, fn: (...args: unknown[]) => void) {
            (handlers[name] ??= []).push(fn);
          },
        },
      },
      emit(name: string, ...args: unknown[]) {
        for (const fn of handlers[name] ?? []) fn(...args);
      },
    };
  }

  it("registers on the error hook and logs a render failure with its request", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const { app, emit } = nitroAppWithHooks();

    renderErrorLogger(app);
    const error = Object.assign(new Error("Cannot read properties"), {
      statusCode: 500,
      unhandled: false,
    });
    emit("error", error, { event: { method: "GET", path: "/report" } });

    expect(consoleError).toHaveBeenCalledTimes(1);
    expect(consoleError).toHaveBeenCalledWith(
      "[render error] [GET] /report -> 500",
      error,
    );
  });

  it("stays silent for errors the framework already logs", () => {
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => {});
    const { app, emit } = nitroAppWithHooks();

    renderErrorLogger(app);
    emit(
      "error",
      Object.assign(new Error("db down"), { statusCode: 500, unhandled: true }),
      { event: { method: "GET", path: "/api/x" } },
    );
    emit("error", { statusCode: 404 }, { event: { path: "/missing" } });

    expect(consoleError).not.toHaveBeenCalled();
  });
});
