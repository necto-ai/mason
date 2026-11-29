# Agent guide

Mason is an agent runtime: one durable agent that runs continuously on one machine and works for one person.

## The shape

```text
packages/mason-core/     the interface over pi-durable: index.ts, package.json, test/
packages/mason-core/src/ what the interface is made of: home, models, device, prompt
examples/    complete agents, each one the size of a recipe
scripts/     operator commands: the offline check
```

- Pass startup configuration to `createAgent`; hosts can use `loadHomeConfig` to load it from a standard home.
  Behavior modules own defaults and validation for their own inputs. Apply changes by reopening, not by reload or setter.
  Expose deployment tradeoffs, not invariants, and document each new knob in the configuration guide.
- Auth and providers are pi's: `auth.json` and `models.json` are pi's files, read by pi's model runtime. Mason seeds a
  starting catalog once, checks the choice against it, and parses neither file beyond that. Do not add an auth module.
- `packages/mason-core/index.ts` is the package entry point. `createAgent(options)` returns an agent; one agent has a conversation,
  a turn, a transcript and a Chord watch. It stays dead simple, and a change that complicates it is a change to argue for.
- `examples/tui/main.mts` is the yardstick: a complete agent with a terminal in front of it. It imports the package and
  nothing of `packages/mason-core/src/`. If it needs more than 100 lines, the interface is wrong, not the example.
- A module in `packages/mason-core/src/` exists only where something varies. The varying inputs are the interface; the part that never varies
  stays behind it, unexported. A module with one caller and no varying input is a wrapper: the code stays in the example.
- `@earendil-works/pi-durable`, `pi-ai`, `pi-env`, `pi-tui` and `chord` are the standard, not dependencies to sit on top
  of: durability, storage, scheduling, the turn, the tool registry, the model runtime, the execution transport, the
  terminal, and the entry, watch and context types all come from them. `AssistantEntry`, `UserEntry`, a `Context` and a
  `WatchHandle` are used as they are, never re-invented. Code that reimplements one of these is a wrong turn.

## Budget

- `packages/mason-core/` as a whole: at most 2,000 lines.
- Every example: at most 100 lines. Today: the TUI is 70.
- `test/` is counted separately. An overrun is paid by another module or the code is cut, never by raising the number.

Measure with `wc -l packages/mason-core/index.ts packages/mason-core/src/*.ts examples/*/*.mts` before calling a piece of work done.

## Working rules

- Work through the [Mason project board](https://github.com/orgs/necto-ai/projects/1) one issue at a time. Keep the example runnable after every step.
- Implement in the example first, working and run. Make it robust. Only then generalize into the package or a module, in
  the same commit that has the example adopt it.
- There is no v0.1 in this branch and nothing is carried for it: no compatibility shims, no legacy paths, no "kept for
  now". When a row's old shape is wrong for the new design, re-derive it and say so.
- Keep the checks green: `npm test --prefix packages/mason-core`, `npm run check --prefix packages/mason-core`, `npm run typecheck --prefix packages/mason-core`, `npm run lint --prefix packages/mason-core`. `npm run tui --prefix packages/mason-core` is the
  interactive surface and is run by hand.
- Release `mason-core` by merging the version bump in `packages/mason-core/package.json` and its lockfile to `main`, then pushing a matching `vX.Y.Z` tag on that commit. [`publish.yml`](.github/workflows/publish.yml) checks the tag and `main` ancestry, runs tests, and publishes to public npm (not GitHub Packages). Configure npm Trusted Publishing for `necto-ai/mason`, workflow `publish.yml`, with direct `npm publish` allowed before pushing the first release tag.
- Never commit credentials, personal data, home directories, transcripts or logs.
- Never run `git clean -fdx`: the ignored files in this repository include other checkouts.
