"use strict";

// Changelog lines without commit hashes. The default formatter prefixes every
// entry with the short hash of the commit that added the changeset; those
// commits are not part of this repository's history, so the prefix would
// point nowhere. Everything else matches the default.

/** @type {import("@changesets/types").GetReleaseLine} */
const getReleaseLine = async (changeset) => {
  const [firstLine, ...rest] = changeset.summary
    .split("\n")
    .map((line) => line.trimEnd());
  const lines = [`- ${firstLine}`, ...rest.map((line) => `  ${line}`)];
  return lines.join("\n");
};

/** @type {import("@changesets/types").GetDependencyReleaseLine} */
const getDependencyReleaseLine = async (changesets, dependenciesUpdated) => {
  if (dependenciesUpdated.length === 0) return "";
  const updated = dependenciesUpdated.map(
    (dependency) => `  - ${dependency.name}@${dependency.newVersion}`,
  );
  return ["- Updated dependencies", ...updated].join("\n");
};

module.exports = { default: { getReleaseLine, getDependencyReleaseLine } };
