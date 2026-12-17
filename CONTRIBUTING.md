# Contributing

Mason runs its TypeScript from source with `--experimental-strip-types`, and keeps its state in `node:sqlite`. There is
no build step and no generated output.

## Setup

Follow [Getting started](packages/mason-core/docs/getting-started.md#run-one-turn-offline) to install
package dependencies and link them for the root examples and scripts.

## Run and check

```sh
npm run tui --prefix packages/mason-core       # a complete agent with a terminal in front of it
npm run check --prefix packages/mason-core     # offline: faux model, temp home, one turn
npm test --prefix packages/mason-core          # the package, on node:test
npm run typecheck --prefix packages/mason-core
npm run lint --prefix packages/mason-core
```

`tui` is the interactive surface: it talks to whatever `MASON_HOME` names, default `~/.mason/tui`, and answers through
ollama at `127.0.0.1:11434` unless a model is passed. `check` is the offline end-to-end proof that a turn completes; the
suite, the compiler and the linter are the other three, and CI runs all of them on every pull request.

`lint` names the musl Biome binary directly. The package's `.npmrc` installs the musl build on purpose, and Biome's own launcher picks
its build by reading `ldd --version`, which on NixOS reports glibc. So the launcher reaches for a binary the install did
not fetch.

The file-transfer example and real SSH fixture run separately from `check`:

```sh
node examples/files/main.mts
bash packages/mason-core/test/ssh-files.sh
```

These use `python3`. The SSH check also needs OpenSSH (client, key generator, and a server that can run on loopback
as the current user). It creates temporary keys and a device home, transfers a 25 MiB file, and checks that
`createAgent({ ssh })` executes in the configured workspace, refuses missing or changed host keys without falling back,
and preserves file errors, command timeouts, and cancellation without persisting raw SSH diagnostics.

The Podman device runs the same startup against a container instead of the host:

```sh
bash packages/mason-core/test/podman-device.sh            # scripted turn, upload, interruption, restart
bash packages/mason-core/test/podman-device.sh --serve    # keep the device up for the TUI
```

It needs rootless Podman, an OpenSSH client and Node 26, keeps one cached image, and removes the container, keys and
workspace when it exits. See the
[configuration guide](packages/mason-core/docs/configuration.md#a-disposable-test-device) for what it proves.

## Startup configuration

See the [configuration guide](packages/mason-core/docs/configuration.md) for the home layout and supported options.

## Service event sources

Pass pi-durable extensions to `createAgent({ extensions })`. An extension can include `services` with a unique name and
an async `run({ signal, emit })` per source. Run until the signal aborts, and handle connection retries and cursors in the
source. Only emit bounded, normalized data of kinds the source may use to wake the agent. `await emit({ id, kind, summary })`
acknowledges the durable receipt write, not an agent reply. Reuse stable IDs on reconnect. Exclude credentials, arbitrary
vendor text, and echoes of the agent's own writes. An event grants no tool permissions.

Mason delivers every event as a steer; pending steers are appended together at the next turn boundary. Follow-up
submissions remain one at a time. See the [service event guide](packages/mason-core/docs/extensions-and-tools.md#service-events)
for the receipt journal, cursor, and runnable example.

## The shape

```text
packages/mason-core/     the interface: createAgent, one conversation, one turn, one watch
packages/mason-core/src/ what the interface is made of
examples/    complete agents; the TUI is the main one
scripts/     the offline check and other operator commands
```

See [AGENTS.md](AGENTS.md) for the core and example line limits. The example is the proof that the interface is simple:
if a complete agent exceeds the example limit, the change belongs in the package.

## Making a change

Pick an issue from the [Mason project board](https://github.com/orgs/necto-ai/projects/1).
Branch from `main` and open a PR against `main`. When the PR is merged or closed without merging, delete the branch locally and on GitHub after preserving any uncommitted work.

1. implement it in `examples/tui/main.mts`, working, and run it;
2. make it robust — failure modes, a second run, a crash mid-turn, and something that pins it;
3. only then name the core and the inputs, move the core into `packages/mason-core/`, and have the example adopt it in the
   same commit.

An example that does not use a module is a module with no working example. If nothing varies between uses, there is no
module: the code stays in the example.

Keep one pull request on one row. Describe what changed, why, and the command that showed it working.
