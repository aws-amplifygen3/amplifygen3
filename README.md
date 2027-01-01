# AWS Amplify Gen 3

_Startup speed meets AWS scale._

**Welcome to the new AWS Amplify.** AWS Amplify builds, hosts, and scales your web app on AWS. It detects your framework — Next.js, Nuxt, Astro, SvelteKit, and more — and sets up the build to match, so you write the app and Amplify handles the infrastructure, IAM, and credentials. When your app needs a backend, one command adds a managed PostgreSQL database, user sign-in, and a Data API. Deploy from your terminal or from Git, preview every change before it goes live, and roll back in one step. As your app grows, connect services like Amazon Aurora DSQL, Amazon S3, and Amazon Bedrock, or private resources in your VPC.

**[Get started](https://docs.aws.amazon.com/amplify/latest/userguide/getting-started.html)** · **[Documentation](https://docs.aws.amazon.com/amplify/)** · **[Roadmap](roadmap/)** · **[FAQs](https://aws.amazon.com/amplify/faqs)**

---

## Get started

- **With your coding agent** — install the Amplify skill, then ask your agent to deploy:
  ```bash
  aws agent-toolkit add-skill --skill-name aws-amplify
  ```
  See [Deploy with AI coding agents](https://docs.aws.amazon.com/amplify/latest/userguide/deploy-with-ai-agents.html).
- **Step by step** — follow [Tutorial: Deploy a website](https://docs.aws.amazon.com/amplify/latest/userguide/getting-started.html).
- **Documentation** — [docs.aws.amazon.com/amplify](https://docs.aws.amazon.com/amplify/).

## Roadmap

To see and influence what we build next, visit the [AWS Amplify roadmap](roadmap/) and vote on a feature or open an issue.

## Using Amplify Gen 2?

Amplify Gen 2 is fully supported and not going away. Find it on GitHub at [github.com/aws-amplify](https://github.com/aws-amplify) and in the docs at [docs.amplify.aws](https://docs.amplify.aws). Looking for Amplify Hosting? See the [Amplify Hosting User Guide](https://docs.aws.amazon.com/amplify/hosting/userguide/welcome.html).

## Packages

This repository contains the open-source packages that power AWS Amplify. Each package family is a self-contained npm workspace with its own lockfile, tests, and release process; nothing is hoisted to the repository root.

| Path | Contents |
| --- | --- |
| [`packages/adapters/js`](packages/adapters/js) | Framework adapters that turn a Next.js, Astro, Nuxt, SvelteKit, Vite, or plain Node.js build into an Amplify Hosting deployment (`@aws-amplifygen3/adapter-*`), plus the deployment manifest tooling and the Node.js server runtime they share. |
| [`packages/client-sdk/js`](packages/client-sdk/js) | Backend client SDK (`@aws-amplifygen3/backend-client-js`, `auth-js`, `db-js`, `postgrest-js`): data, auth, and server-side database access. |

## Developing

Work inside the family you are changing:

```bash
cd packages/adapters/js
npm ci
npm test
```

The root `package.json` only carries convenience scripts (`npm run adapters:test`, `npm run client-sdk:test`). For contributor and agent setup conventions, see [AGENTS.md](AGENTS.md).

## Continuous integration

Workflows live in [`.github/workflows`](.github/workflows) and are path-filtered to the family they cover. For the adapters, `ci` runs the unit suites and repo checks on Node 22, 24, and 26, and `<adapter>-integration` builds a fixture app with the packed adapter and verifies the emitted `.amplify` output. No credentials are needed, so pull requests from forks run the same checks.

## Contributing

To contribute code, see [CONTRIBUTING.md](CONTRIBUTING.md). To request or vote on features, use the [roadmap](roadmap/).

## Security

See [SECURITY.md](SECURITY.md) for how to report a vulnerability.

## License

This project is licensed under the Apache-2.0 License. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
