---
"@aws-amplifygen3/adapter-nodejs": patch
---

Run the server with the working directory set to the packaged project root (`compute/<name>/app/`) instead of the compute root. Paths resolved against `process.cwd()`, such as `path.resolve("public")`, a views directory or a data file, now resolve the same way they do under `node <entrypoint>` from the project root, instead of failing with `ENOENT`. For a workspace-root project with an entrypoint such as `apps/web/server.js`, the working directory is the workspace root. Code that worked around the old working directory by prefixing paths with `app/` must drop the prefix.

A file still has to be in the artifact. With dependency tracing on, directories and files that a dependency resolves against the working directory (`express.static("public")`, Express's default `views` directory, `dotenv`'s `.env`) are not packaged. Use `--static-dir`, a traced form such as `express.static(path.resolve("public"))`, or `--no-trace`. With `--no-trace`, a `.env` file in the project is packaged, and `dotenv` now loads it at runtime.
