# Agent guide

Mason embeds one durable agent on one machine. The public package entry point is `packages/mason-core/index.ts`;
examples use it rather than deep imports. Keep the simple startup path simple.

- Reuse Pi's runtime, model catalog, auth, tool registry, and protocol types as provided. Pass behavior options at startup;
  modules own their defaults and validation. Document deployment knobs in the [configuration guide](packages/mason-core/docs/configuration.md).
- Prove changes in the smallest relevant runnable example and at the public interface. Keep examples runnable.
- Keep core source at or under 2,500 lines (tests excluded) and each example at or under 100 lines. Measure with
  `wc -l packages/mason-core/index.ts packages/mason-core/src/**/*.ts examples/*/*.mts`.
- Work one issue at a time through the [Mason project board](https://github.com/orgs/necto-ai/projects/1). See
  [Contributing](CONTRIBUTING.md#run-and-check) for local checks and [publish.yml](.github/workflows/publish.yml) for release gates.
- Never commit credentials, personal data, agent homes, transcripts, or logs. Never run `git clean -fdx`; ignored paths include checkouts.
