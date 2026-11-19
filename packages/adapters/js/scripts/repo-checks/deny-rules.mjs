/**
 * Shapes of internal references that must not appear in anything public:
 * the exported repository tree (deny-list.test.ts) and the bytes of a tarball
 * about to be staged on npm (scripts/scan-tarballs.mjs). One list, so the two
 * checks cannot drift.
 */
/** @typedef {{ name: string, pattern: RegExp }} DenyRule */

/** @type {DenyRule[]} */
export const PUBLIC_DENY = [
  // The `@amzn` org on npmjs.com is reserved and kept empty, so a dependency on
  // it can only resolve against an internal registry. Nothing in this repo may
  // use it: packages that are never published carry the public scope too and
  // are kept off the registry by `"private": true` (checked below).
  { name: "internal npm scope", pattern: /@amzn\// },
  // Matches a hostname or an email address on one of the internal domains.
  // The optional `local@` keeps an employee address from matching as the bare
  // public `amazon.com` host.
  {
    name: "internal hostname",
    pattern:
      /(?:\b[a-z0-9._%+-]+@)?\b(?:[a-z0-9.-]+\.)?(amazon\.com|amazon\.dev|a2z\.com|aws\.dev)\b/i,
  },
  // Build-system names and the directory layout its workspaces and build
  // outputs use.
  {
    name: "internal build tooling",
    pattern:
      /\bbrazil[-_a-z]*\b|npm-pretty-much|\bNpmPrettyMuch\b|\bAL2_x86_64\b|DEV\.STD\.PTHREAD|\/workplace\//i,
  },
  {
    name: "internal review or ticket ids",
    pattern: /\bCR-\d{6,}\b|\b[PVD]\d{8,}\b|\bSIM-?\d+\b/,
  },
  {
    name: "API Gateway endpoint",
    pattern: /[a-z0-9]{10}\.execute-api\.[a-z0-9-]+\.amazonaws\.com/,
  },
  // Any twelve-digit number, except the two ids AWS documentation reserves for
  // examples (111122223333, 123456789012). The public tree's .gitleaks.toml
  // allows the same two.
  {
    name: "AWS account id",
    pattern: /\b(?!111122223333\b|123456789012\b)\d{12}\b/,
  },
];

/**
 * Public hostnames and the standard open-source mailboxes the hostname rule
 * must not flag. Any other `user@amazon.com` address is an internal reference.
 */
export const PUBLIC_HOSTNAMES = [
  /^(www\.)?amazon\.com$/i,
  /^aws\.amazon\.com$/i,
  /^docs\.aws\.amazon\.com$/i,
  /^opensource-codeofconduct@amazon\.com$/i,
  /^aws-security@amazon\.com$/i,
  /^github\.com$/i,
  // Public AWS console hosts and the AWS SDK maintainers' mailboxes, which
  // appear in vendored AWS SDK packages. (`*.amazonaws.com` never matches the
  // hostname rule, so it needs no entry here.)
  /^(?:[a-z0-9{}.-]+\.)?(?:signin|console)\.aws\.amazon\.com$/i,
  /^aws-(?:cryptools|sdk-js|cdk-team)@amazon\.com$/i,
];

/**
 * True when `line` carries a hit for `rule`. The hostname rule excludes the
 * public hostnames and mailboxes above.
 * @param {DenyRule} rule
 * @param {string} line
 * @returns {boolean}
 */
export function matches(rule, line) {
  if (rule.name !== "internal hostname") {
    // A rule loaded with a `g` or `y` flag is stateful: `.test()` advances
    // `lastIndex` and the same object is reused for every line. Reset first.
    rule.pattern.lastIndex = 0;
    return rule.pattern.test(line);
  }
  const flags = rule.pattern.flags.includes("g")
    ? rule.pattern.flags
    : rule.pattern.flags + "g";
  const re = new RegExp(rule.pattern.source, flags);
  for (const m of line.matchAll(re)) {
    if (!PUBLIC_HOSTNAMES.some((pub) => pub.test(m[0]))) return true;
  }
  return false;
}
