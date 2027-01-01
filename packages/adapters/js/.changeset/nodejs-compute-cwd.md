---
"@aws-amplifygen3/adapter-nodejs": minor
---

The packaged server now starts in its packaged project directory, so a relative read such as `fs.readFile("content/en.txt")` resolves against the packaged copy of the project tree it reads in local development, and an ES module entrypoint whose path contains `%` or `#` loads. `contributeServer` accepts `workingDirectory`, a subdirectory to start the server in that the dependency trace also resolves relative reads from, and `applicationDirectories`, further directories to create in the artifact.
