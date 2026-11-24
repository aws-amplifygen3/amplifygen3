import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { RoutePrefixError } from "../routes/static-with-api.js";
import type { NormalizedServer } from "../types.js";
import { normalizeServers } from "../types.js";
import {
  AmplifyBuildConfigError,
  assertEntrypointTraceable,
  assertOutputDirectorySafe,
  assertStaticNotShadowed,
  assertStaticOutsideOutput,
} from "./guards.js";

const temps: string[] = [];

function makeProjectRoot(): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "guards-test-")));
  temps.push(root);
  return root;
}

function serverWith(routes?: string[]): NormalizedServer {
  const declaration = routes
    ? { entrypoint: "server.js", routes }
    : { entrypoint: "server.js" };
  const [server] = normalizeServers({ web: declaration });
  return server;
}

function serverAt(entrypoint: string): NormalizedServer {
  const [server] = normalizeServers({ web: { entrypoint } });
  return server;
}

afterEach(() => {
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true });
  }
  temps.length = 0;
});

describe("assertStaticNotShadowed", () => {
  // (a) omitted routes default to ["/"] in normalizeServers, which is the
  // precise misconfiguration this guard exists to reject.
  it("throws when omitted routes default to the root prefix beside static assets", () => {
    const server = serverWith();
    expect(server.routePrefixes).toEqual(["/"]);

    expect(() => {
      assertStaticNotShadowed(server, "public");
    }).toThrow(AmplifyBuildConfigError);

    try {
      assertStaticNotShadowed(server, "public");
      expect.unreachable("expected the root prefix to be rejected");
    } catch (error) {
      if (!(error instanceof AmplifyBuildConfigError)) {
        throw error;
      }
      expect(error.message).toContain('"/"');
      expect(error.message).toContain("routes");
      expect(error.message).toContain("web");
      expect(error.message).toContain("public");
      expect(error.message).toContain('["/api"]');
    }
  });

  it("throws when an explicit root prefix is declared beside static assets", () => {
    expect(() => {
      assertStaticNotShadowed(serverWith(["/"]), "dist");
    }).toThrow(AmplifyBuildConfigError);
  });

  it("throws when a trailing-slash prefix normalizes to the root", () => {
    expect(() => {
      assertStaticNotShadowed(serverWith(["//"]), "dist");
    }).toThrow(AmplifyBuildConfigError);
  });

  // Not rewrapped: one customer mistake must not get two competing messages.
  it("propagates RoutePrefixError for conflicting prefixes without rewrapping", () => {
    expect(() => {
      assertStaticNotShadowed(serverWith(["/api", "/"]), "dist");
    }).toThrow(RoutePrefixError);
  });

  // (b) NEGATIVE CONTROL: an unconditionally throwing guard fails here.
  it("does not throw for explicit non-root prefixes beside static assets", () => {
    expect(() => {
      assertStaticNotShadowed(serverWith(["/api"]), "public");
    }).not.toThrow();
    expect(() => {
      assertStaticNotShadowed(serverWith(["/api", "/events"]), "dist");
    }).not.toThrow();
  });

  // NEGATIVE CONTROL: a static-free server is the ordinary standalone
  // workload. "" is the platform's no-static-assets sentinel, so there is no
  // static tree to shadow and a root prefix is correct there.
  it("does not throw for a static-free server that owns every path", () => {
    expect(() => {
      assertStaticNotShadowed(serverWith(), "");
    }).not.toThrow();
    expect(() => {
      assertStaticNotShadowed(serverWith(["/"]), "   ");
    }).not.toThrow();
  });
});

describe("assertStaticOutsideOutput", () => {
  // (c)
  it("throws when the static directory equals the output directory", () => {
    const root = makeProjectRoot();
    expect(() => {
      assertStaticOutsideOutput(root, ".amplify", ".amplify");
    }).toThrow(AmplifyBuildConfigError);
  });

  // (d)
  it("throws when the static directory is nested inside the output directory", () => {
    const root = makeProjectRoot();
    try {
      assertStaticOutsideOutput(root, ".amplify/static", ".amplify");
      expect.unreachable("expected static-inside-output to be rejected");
    } catch (error) {
      if (!(error instanceof AmplifyBuildConfigError)) {
        throw error;
      }
      expect(error.message).toContain(path.join(root, ".amplify", "static"));
      expect(error.message).toContain(path.join(root, ".amplify"));
      expect(error.message).toContain("static_directory");
      expect(error.message).toContain("output_directory");
    }
  });

  // (e)
  it("throws when the output directory is nested inside the static directory", () => {
    const root = makeProjectRoot();
    expect(() => {
      assertStaticOutsideOutput(root, "public", "public/.amplify");
    }).toThrow(AmplifyBuildConfigError);
  });

  // (f) NEGATIVE CONTROL
  it("does not throw for sibling static and output directories", () => {
    const root = makeProjectRoot();
    expect(() => {
      assertStaticOutsideOutput(root, "public", ".amplify");
    }).not.toThrow();
    expect(() => {
      assertStaticOutsideOutput(root, "dist/client", "dist-amplify");
    }).not.toThrow();
  });

  it("resolves symlinked directories before comparing containment", () => {
    const root = makeProjectRoot();
    const output = path.join(root, ".amplify");
    mkdirSync(output, { recursive: true });
    symlinkSync(output, path.join(root, "public"));

    expect(() => {
      assertStaticOutsideOutput(root, "public", ".amplify");
    }).toThrow(AmplifyBuildConfigError);
  });
});

describe("assertEntrypointTraceable", () => {
  // The default (`trace` undefined) and an explicit `true` both mean tracing
  // is on; only `--no-trace` (`false`) turns the guard off.
  it.each([".ts", ".tsx", ".mts", ".cts"])(
    "throws for a %s entrypoint while tracing is on",
    (extension) => {
      const entrypoint = `server/main${extension}`;

      for (const trace of [undefined, true]) {
        try {
          assertEntrypointTraceable(serverAt(entrypoint), trace);
          expect.unreachable("expected the TypeScript entrypoint to be rejected");
        } catch (error) {
          expect(error).toBeInstanceOf(AmplifyBuildConfigError);
          const { message } = error as AmplifyBuildConfigError;
          expect(message).toContain(`"web"`);
          expect(message).toContain(`"${entrypoint}"`);
          expect(message).toContain("TypeScript");
          // Both ways forward, in the customer's own terms.
          expect(message).toContain('"dist/server.js"');
          expect(message).toContain("--no-trace");
        }
      }
    },
  );

  it("matches the extension case-insensitively", () => {
    expect(() => {
      assertEntrypointTraceable(serverAt("Server.TS"), undefined);
    }).toThrow(AmplifyBuildConfigError);
  });

  it("does not throw for a TypeScript entrypoint when tracing is off", () => {
    expect(() => {
      assertEntrypointTraceable(serverAt("server/main.ts"), false);
    }).not.toThrow();
  });

  it.each(["server.js", "server.mjs", "server.cjs", "dist/server.js", "bin/server"])(
    "does not throw for the JavaScript entrypoint %s",
    (entrypoint) => {
      expect(() => {
        assertEntrypointTraceable(serverAt(entrypoint), undefined);
      }).not.toThrow();
    },
  );

  // A ".ts" directory segment is not a TypeScript file.
  it("judges the file extension, not a directory name", () => {
    expect(() => {
      assertEntrypointTraceable(serverAt("lib.ts/server.js"), undefined);
    }).not.toThrow();
  });
});

describe("assertOutputDirectorySafe", () => {
  // (h)
  it('throws when the output directory is "." and equals the project root', () => {
    const root = makeProjectRoot();
    try {
      assertOutputDirectorySafe({
        projectRoot: root,
        outputDirectory: ".",
        entrypoints: ["server.js"],
      });
      expect.unreachable("expected the project root to be rejected");
    } catch (error) {
      if (!(error instanceof AmplifyBuildConfigError)) {
        throw error;
      }
      expect(error.message).toContain(root);
      expect(error.message).toContain("output_directory");
      expect(error.message).toContain(".amplify");
    }
  });

  // (i)
  it('throws when the output directory is ".." and contains the project root', () => {
    const root = makeProjectRoot();
    expect(() => {
      assertOutputDirectorySafe({
        projectRoot: root,
        outputDirectory: "..",
        entrypoints: ["server.js"],
      });
    }).toThrow(AmplifyBuildConfigError);
  });

  // (j)
  it("throws when the output directory is an absolute path outside the project", () => {
    const root = makeProjectRoot();
    const elsewhere = makeProjectRoot();
    expect(() => {
      assertOutputDirectorySafe({
        projectRoot: root,
        outputDirectory: elsewhere,
        entrypoints: ["server.js"],
      });
    }).toThrow(AmplifyBuildConfigError);
  });

  // (k)
  it("throws when the output directory contains a declared entrypoint", () => {
    const root = makeProjectRoot();
    try {
      assertOutputDirectorySafe({
        projectRoot: root,
        outputDirectory: "src",
        entrypoints: ["src/server.js"],
      });
      expect.unreachable("expected the entrypoint-inside-output case to throw");
    } catch (error) {
      if (!(error instanceof AmplifyBuildConfigError)) {
        throw error;
      }
      expect(error.message).toContain("src/server.js");
      expect(error.message).toContain(path.join(root, "src"));
      expect(error.message).toContain(".amplify");
    }
  });

  // entrypoints is PLURAL: the second server's entrypoint must be checked too.
  it("throws when a non-first declared entrypoint is inside the output directory", () => {
    const root = makeProjectRoot();
    expect(() => {
      assertOutputDirectorySafe({
        projectRoot: root,
        outputDirectory: "build",
        entrypoints: ["server.js", "build/api.js"],
      });
    }).toThrow(AmplifyBuildConfigError);
  });

  // (l)
  it("throws when the output directory contains the declared static directory", () => {
    const root = makeProjectRoot();
    expect(() => {
      assertOutputDirectorySafe({
        projectRoot: root,
        outputDirectory: "build",
        entrypoints: ["server.js"],
        staticDirectory: "build/public",
      });
    }).toThrow(AmplifyBuildConfigError);
  });

  // (m) NEGATIVE CONTROL: the ordinary combination must be accepted.
  it("does not throw for the ordinary .amplify + server.js + public combination", () => {
    const root = makeProjectRoot();
    expect(() => {
      assertOutputDirectorySafe({
        projectRoot: root,
        outputDirectory: ".amplify",
        entrypoints: ["server.js"],
        staticDirectory: "public",
      });
    }).not.toThrow();
  });

  it("does not throw for a nested output directory beside sibling entrypoints", () => {
    const root = makeProjectRoot();
    expect(() => {
      assertOutputDirectorySafe({
        projectRoot: root,
        outputDirectory: "build/amplify",
        entrypoints: ["src/server.js", "src/api.js"],
        staticDirectory: "build/client",
      });
    }).not.toThrow();
  });

  it("throws when a symlinked output directory escapes the project root", () => {
    const root = makeProjectRoot();
    const outside = makeProjectRoot();
    symlinkSync(outside, path.join(root, "artifact"));

    expect(() => {
      assertOutputDirectorySafe({
        projectRoot: root,
        outputDirectory: "artifact",
        entrypoints: ["server.js"],
      });
    }).toThrow(AmplifyBuildConfigError);
  });

  it("throws when a symlinked output directory resolves back to the project root", () => {
    const root = makeProjectRoot();
    symlinkSync(root, path.join(root, "artifact"));

    expect(() => {
      assertOutputDirectorySafe({
        projectRoot: root,
        outputDirectory: "artifact",
        entrypoints: ["server.js"],
      });
    }).toThrow(AmplifyBuildConfigError);
  });

  it("resolves a symlinked project root before comparing containment", () => {
    const real = makeProjectRoot();
    const linkParent = makeProjectRoot();
    const link = path.join(linkParent, "project-link");
    symlinkSync(real, link);
    mkdirSync(path.join(real, ".amplify"), { recursive: true });
    writeFileSync(path.join(real, "server.js"), "", "utf8");

    expect(() => {
      assertOutputDirectorySafe({
        projectRoot: link,
        outputDirectory: path.join(real, ".amplify"),
        entrypoints: ["server.js"],
      });
    }).not.toThrow();
  });

  // (g) applies to every guard in this module.
  it("throws AmplifyBuildConfigError from every guard", () => {
    const root = makeProjectRoot();
    const thrown: unknown[] = [];

    for (const guard of [
      () => assertStaticNotShadowed(serverWith(), "public"),
      () => assertStaticOutsideOutput(root, ".amplify", ".amplify"),
      () =>
        assertOutputDirectorySafe({
          projectRoot: root,
          outputDirectory: ".",
          entrypoints: ["server.js"],
        }),
      () => assertEntrypointTraceable(serverAt("server.ts"), undefined),
    ]) {
      try {
        guard();
        expect.unreachable("expected the guard to throw");
      } catch (error) {
        thrown.push(error);
      }
    }

    expect(thrown).toHaveLength(4);
    for (const error of thrown) {
      expect(error).toBeInstanceOf(AmplifyBuildConfigError);
      expect(error).toBeInstanceOf(Error);
      expect((error as AmplifyBuildConfigError).name).toBe(
        "AmplifyBuildConfigError",
      );
    }
  });
});
