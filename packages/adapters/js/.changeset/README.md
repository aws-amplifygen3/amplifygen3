# Changesets

Each published package is versioned independently with
[changesets](https://github.com/changesets/changesets). When a pull request
changes a package's behavior, add a changeset describing the change and the
semver bump it warrants:

```bash
npx changeset
```

Commit the generated markdown file with your change. Releases consume the
pending changesets to bump versions and write changelogs.
