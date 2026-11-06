# @aws-amplifygen3/bundle-tools

Build-time helpers for the adapters' `esbuild-bundle` scripts. Vendors a
package and its transitive dependencies into a bundle's `node_modules`,
copying only each package's published files (npm `files` semantics) and
keeping a nested `node_modules` entry only when it pins a different version
than the flat copy.

Private: used from the workspace only and never published.
