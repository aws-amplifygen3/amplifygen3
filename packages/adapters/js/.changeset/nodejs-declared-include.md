---
"@aws-amplifygen3/adapter-nodejs": minor
---

A server declaration in `amplify.jsonc` accepts an `include` list of project-relative files or directories to package beyond what the dependency trace finds, for templates, locales or data files the code picks at runtime. A directory brings its whole subtree, a symlink ships with its in-project target, and an entry that matches nothing prints a build warning.
