---
"@aws-amplifygen3/adapter-nodejs": minor
---

The dependency trace resolves conditional `exports` and `imports` under each condition set the compute's Node runtime can use (`node` with `node-addons` by default, `node` alone under `--no-addons`) and packages every file they select, so a package that lists a `node-addons` branch ships the file Node loads. `contributeServer` accepts `runtimeConditions` for extra conditions the deployed runtime enables, and the trace covers every combination of up to five of them (beyond five, the combinations of up to five sets passed in `runtimeConditionGroups`, or else all and none, with a build warning).
