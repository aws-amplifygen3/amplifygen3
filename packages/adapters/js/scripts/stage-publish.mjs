#!/usr/bin/env node
/**
 * Stage every publishable workspace whose current version is not on the
 * registry. Run by the release workflow after a "version packages" pull
 * request has been merged.
 *
 * `npm stage publish` puts the tarball in the registry in a state that is not
 * installable until a person runs `npm stage approve` with 2FA. A short-lived
 * CI credential cannot run `npm stage approve`, so the workflow structurally
 * cannot make its own release public. `changeset publish` is not used because
 * it shells out to `npm publish`, which a staging-only trusted publisher
 * refuses.
 *
 * Choices, each the result of a failure seen while rehearsing this flow:
 *  - Refuse to run unless HEAD is the commit that triggered the workflow. The
 *    changesets action checks out its version branch to bump versions and
 *    leaves the working tree there; staging from it would publish versions
 *    nobody has reviewed.
 *  - Topological order over the workspaces' own dependencies. There is no
 *    atomic multi-package publish, so a dependency must reach the registry
 *    before its dependents.
 *  - Only an HTTP 404 from the registry means "not published". Any other
 *    error aborts, so an outage cannot be misread as a pending release.
 *  - The dist-tag is computed, never typed: a version below the registry's
 *    current `latest` is tagged `latest-<major>` so a back-release never
 *    moves `latest`.
 *  - Runs `npm stage publish` with cwd set to the package directory; npm's
 *    `stage` command is unaware of workspaces.
 *
 *   node scripts/stage-publish.mjs           # stage
 *   node scripts/stage-publish.mjs --dry-run # print the plan, stage nothing
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";
import {
  distTagFor as computeDistTag,
  publishedFromView,
  topologicalOrder,
} from "./release-lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dryRun = process.argv.includes("--dry-run");

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { encoding: "utf8", stdio: "pipe", ...opts });

// ---- refuse to stage from a tree other than the triggering commit ----------
if (process.env.GITHUB_SHA) {
  const head = run("git", ["rev-parse", "HEAD"], { cwd: root }).trim();
  if (head !== process.env.GITHUB_SHA) {
    console.error(
      `refusing to stage: HEAD is ${head} but this run was triggered by ` +
        `${process.env.GITHUB_SHA}. An earlier step moved the working tree.`,
    );
    process.exit(1);
  }
}

// ---- npm floor: `npm stage` exists from 11.15.0; dist-tags over OIDC from 11.21.0
const npmVersion = run("npm", ["--version"]).trim();
if (!semver.gte(npmVersion, "11.21.0")) {
  console.error(
    `npm ${npmVersion} is too old for staged publishing with a dist-tag ` +
      `(need >= 11.21.0). Run \`npm install -g npm@latest\` first.`,
  );
  process.exit(1);
}

// ---- publishable workspaces, from the root manifest's workspaces list -------
const rootManifest = JSON.parse(
  readFileSync(join(root, "package.json"), "utf8"),
);
const workspaces = rootManifest.workspaces
  .map((rel) => {
    const dir = join(root, rel);
    const manifest = JSON.parse(
      readFileSync(join(dir, "package.json"), "utf8"),
    );
    return {
      dir,
      rel,
      name: manifest.name,
      version: manifest.version,
      manifest,
    };
  })
  .filter((w) => w.manifest.private !== true);

if (workspaces.length === 0) {
  console.error("no publishable workspaces found");
  process.exit(1);
}

// ---- topological order over intra-repo dependencies ------------------------
const ordered = topologicalOrder(workspaces);
console.log("publish order:", ordered.map((w) => w.name).join(" -> "));

// ---- registry state --------------------------------------------------------
const npmView = (spec, field) => {
  try {
    return {
      ok: true,
      out: run("npm", ["view", spec, field, "--json"]).trim(),
    };
  } catch (err) {
    const text = `${err.stdout ?? ""}${err.stderr ?? ""}`;
    if (/E404|404 Not Found|code E404/.test(text))
      return { ok: false, missing: true };
    throw new Error(
      `cannot determine registry state of ${spec}; refusing to guess. Registry said:\n${text}`,
    );
  }
};

const isPublished = ({ name, version }) =>
  publishedFromView(version, npmView(`${name}@${version}`, "version"));

const distTagFor = ({ name, version }) => {
  const r = npmView(name, "dist-tags");
  const live = r.missing ? undefined : JSON.parse(r.out || "{}").latest;
  return computeDistTag(version, live);
};

const pending = [];
for (const w of ordered) {
  const published = isPublished(w);
  const tag = published ? "-" : distTagFor(w);
  console.log(
    `  ${w.name}@${w.version}: ${published ? "already published" : `NEEDS STAGING (tag ${tag})`}`,
  );
  if (!published) pending.push({ ...w, tag });
}

if (pending.length === 0) {
  console.log("nothing to stage.");
  process.exit(0);
}
if (dryRun) {
  console.log("dry run: staging nothing.");
  process.exit(0);
}

// ---- stage, in order -------------------------------------------------------
for (const w of pending) {
  console.log(
    `\n=== npm stage publish ${w.name}@${w.version} --tag ${w.tag} ===`,
  );
  try {
    execFileSync("npm", ["stage", "publish", "--tag", w.tag], {
      cwd: w.dir,
      stdio: "inherit",
    });
  } catch {
    console.error(
      `\nstaging failed for ${w.name}@${w.version}. Earlier packages in the ` +
        `order may already be staged: inspect with \`npm stage list\` and ` +
        `\`npm stage reject <stage-id>\` before re-running, since a version ` +
        `that exists as a stage cannot be re-staged or published.`,
    );
    process.exit(1);
  }
}

// ---- hand the approval steps to a maintainer ---------------------------------
const lines = [
  "## Staged: awaiting approval",
  "",
  "These versions are in the registry but **not installable** until approved.",
  "`npm stage approve` needs interactive 2FA and cannot be run by CI.",
  "",
  "Approve **in this order** (dependencies first; npm does not enforce it):",
  "",
  "```bash",
  "npm stage list                 # stage ids",
  ...pending.flatMap((w) => [
    `# ${w.name}@${w.version}  (tag ${w.tag})`,
    `npm stage view <stage-id>      # inspect the tarball first`,
    `npm stage approve <stage-id>`,
  ]),
  "```",
  "",
  "Then verify each: `npm view <name>@<version> _npmUser dist.attestations`",
  "(expect `_npmUser.name` = GitHub Actions, attestations present) and",
  "`npm view <name> dist-tags` (expect `latest` where intended).",
  "",
];
const summary = process.env.GITHUB_STEP_SUMMARY;
if (summary) appendFileSync(summary, lines.join("\n") + "\n");
console.log("\n" + lines.join("\n"));
