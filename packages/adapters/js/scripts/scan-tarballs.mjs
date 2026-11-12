#!/usr/bin/env node
/**
 * Fail when a packed tarball carries an internal reference.
 *
 * A published version is permanent, so this runs on the exact bytes about to
 * be staged. It greps the decompressed stream rather than an extracted tree:
 * an extraction that silently fails would report every tarball clean. The
 * rules are the repository's deny list (scripts/repo-checks/deny-rules.mjs),
 * so the tarball check and the source-tree check cannot drift apart.
 *
 * Runs as part of the root `posttest`, after the pack step, and shares that
 * step's gate (`isCiBuild`): outside CI there are no tarballs to scan, so it
 * is a no-op; `--force` scans whatever is in the directory, for use after
 * `npm run pack:registry`. Under CI a missing or empty directory is a failure:
 * it means the pack step did not run and the release gate would be hollow.
 *
 *   node scripts/scan-tarballs.mjs [dir=build/registry-tarballs] [--force]
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { PUBLIC_DENY, matches } from "./repo-checks/deny-rules.mjs";
import { isCiBuild } from "./pack-registry-tarballs.mjs";

/**
 * The text of a tar archive's first-party entries, with the 512-byte entry
 * headers removed. Headers hold octal size and checksum fields that match
 * digit-only rules such as the AWS account id. Entries under a vendored
 * `node_modules/` are third-party packages already public under their own
 * names; their docs carry example addresses and test vectors that are not
 * references from this repository, so they are skipped and counted.
 */
function firstPartyText(tar) {
  const parts = [];
  let skipped = 0;
  let longName;
  let off = 0;
  const fail = (what) => {
    throw new Error(`cannot parse tar at offset ${off}: ${what}`);
  };
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break; // end-of-archive blocks
    const field = (a, b) =>
      header.subarray(a, b).toString("latin1").replace(/\0.*$/, "");
    const sizeField = field(124, 136).trim();
    // The size is 11 octal digits (or empty for a directory). A base-256
    // (GNU) size has its high bit set; anything else here is corruption.
    // Either way an unreadable size would desynchronise every later entry,
    // so the scan refuses rather than report what it did not read.
    if (!/^[0-7]*$/.test(sizeField))
      fail(`size field is not octal: ${JSON.stringify(sizeField)}`);
    const size = sizeField === "" ? 0 : parseInt(sizeField, 8);
    if (!Number.isSafeInteger(size) || size < 0)
      fail(`size ${size} is not a non-negative integer`);
    const start = off + 512;
    if (start + size > tar.length)
      fail(`entry runs past the end of the archive (${size} bytes)`);
    const typeflag = String.fromCharCode(header[156]);
    const data = tar.subarray(start, start + size);
    if (typeflag === "L") {
      // GNU long name: applies to the next entry.
      longName = data.toString("latin1").replace(/\0.*$/, "");
    } else {
      const prefix = field(345, 500);
      const name =
        longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
      longName = undefined;
      if (typeflag === "0" || typeflag === "\0") {
        if (/(^|\/)node_modules\//.test(name)) skipped++;
        else parts.push(data.toString("latin1"));
      } else if (!"125x".includes(typeflag)) {
        // Hard link, symlink, directory and pax header are known and carry no
        // scannable file body; anything else is a shape this parser does
        // not understand.
        fail(`unsupported entry type ${JSON.stringify(typeflag)} for ${name}`);
      }
    }
    off = start + Math.ceil(size / 512) * 512;
  }
  if (off < tar.length && !tar.subarray(off).every((b) => b === 0)) {
    fail("trailing bytes after the last entry are not end-of-archive padding");
  }
  return { text: parts.join("\n"), skipped };
}

const args = process.argv.slice(2);
const force = args.includes("--force");
const dir = args.find((a) => !a.startsWith("--")) ?? "build/registry-tarballs";
if (!force && !isCiBuild()) {
  console.log(
    "tarball scan: skipped outside CI (run `npm run pack:registry && node scripts/scan-tarballs.mjs --force` to scan locally)",
  );
  process.exit(0);
}
let tarballs;
try {
  tarballs = readdirSync(dir).filter((f) => f.endsWith(".tgz"));
} catch (err) {
  console.error(
    `cannot read ${dir}: ${err.code ?? err.message}. The pack step did not run.`,
  );
  process.exit(1);
}
if (tarballs.length === 0) {
  console.error(`no tarballs in ${dir}. The pack step did not run.`);
  process.exit(1);
}

let failed = 0;
for (const file of tarballs) {
  let bytes;
  let skipped;
  try {
    ({ text: bytes, skipped } = firstPartyText(
      gunzipSync(readFileSync(join(dir, file))),
    ));
  } catch (err) {
    console.error(`FAIL ${file}: ${err.message}`);
    console.error("an archive this scan cannot read in full is not clean.");
    process.exit(1);
  }
  const hits = [];
  // Line by line, so a hit is reported with its surroundings and the hostname
  // allowlist applies per match as it does in the source-tree check.
  const lines = bytes.split(/\r?\n/);
  for (const rule of PUBLIC_DENY) {
    let n = 0;
    for (const line of lines) {
      if (n >= 3) break;
      if (!matches(rule, line)) continue;
      hits.push(
        `${rule.name}: ${line
          .replace(/[^\x20-\x7e]/g, "\u00b7")
          .trim()
          .slice(0, 120)}`,
      );
      n++;
    }
  }
  if (hits.length) {
    failed++;
    console.log(`FAIL ${file}`);
    for (const h of hits) console.log(`     ${h}`);
  } else {
    console.log(
      `ok   ${file}${skipped ? ` (${skipped} vendored node_modules entries not scanned)` : ""}`,
    );
  }
}
if (failed) {
  console.error(
    `\n${failed} tarball(s) carry internal references; nothing may be staged.`,
  );
  process.exit(1);
}
console.log(`\nall ${tarballs.length} tarballs clean`);
