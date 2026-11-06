import { afterEach, describe, expect, it, vi } from "vitest";
import logger from "@opennextjs/aws/logger.js";
import { ensureNextjsVersionSupported } from "../../src/opennext/build.js";
import type * as buildHelper from "@opennextjs/aws/build/helper.js";

// The gate mirrors the adapter's peer range `>=15.5.15 <16 || >=16.2.0`:
// @opennextjs/aws's range below 16, the native adapter's from 16.2.0. Below
// the floor the build stops; 16.0 and 16.1 build through OpenNext with a
// warning, because upstream does not support them. 16.2.x dispatches to the
// native adapter before OpenNext is involved, so the gate stays silent there.
describe("ensureNextjsVersionSupported", () => {
  const opts = (nextVersion: string) =>
    ({ nextVersion }) as unknown as buildHelper.BuildOptions;
  afterEach(() => vi.restoreAllMocks());

  it("exits below 15.5.15", () => {
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);
    const error = vi.spyOn(logger, "error").mockImplementation(() => {});
    ensureNextjsVersionSupported(opts("15.5.14"));
    expect(exit).toHaveBeenCalledWith(1);
    expect(error.mock.calls[0]?.[0]).toMatch(/>=15\.5\.15 <16 \|\| >=16\.2\.0/);
  });

  it("warns, and continues, for 16.0 and 16.1 (the OpenNext gap)", () => {
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    for (const v of ["16.0.0", "16.1.0", "16.1.9"]) {
      ensureNextjsVersionSupported(opts(v));
    }
    expect(exit).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(3);
    expect(warn.mock.calls[0]?.[0]).toMatch(/16\.0 and 16\.1/);
  });

  it("is silent inside the supported range", () => {
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation((() => undefined) as never);
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    for (const v of ["15.5.15", "15.9.0", "16.2.0", "16.2.2", "16.2.3"]) {
      ensureNextjsVersionSupported(opts(v));
    }
    expect(exit).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
