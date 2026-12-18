// ESLint flat config. It keeps what the previous .eslintrc.js checked:
// eslint:recommended with Node.js and ES2022 globals, parsed as ES modules,
// on *.js files only.
const js = require("@eslint/js");
const globals = require("globals");

module.exports = [
  {
    ignores: [
      "**/node_modules/",
      "**/dist/",
      "**/build/",
      "**/coverage/",
      // Anchored to this directory, as the .eslintrc pattern was.
      "test/fixtures/",
      // ESLint 8 linted only *.js by default; flat config adds these.
      "**/*.mjs",
      "**/*.cjs",
    ],
  },
  {
    files: ["**/*.js"],
    ...js.configs.recommended,
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: "module",
      globals: { ...globals.node, ...globals.es2022 },
    },
  },
];
