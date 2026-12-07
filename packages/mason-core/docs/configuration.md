# Configuration

Use an inline object when your application owns the configuration. Use `loadHomeConfig(home?)` when you want
someone to edit JSON without changing the application. Both pass the same startup options to `createAgent`.

```ts
import { createAgent } from "mason-core";

const { agent } = await createAgent({ tools: { maxDeclared: 8 } });
```

For an editable home, let the helper load the file first:

```ts
import { createAgent, loadHomeConfig } from "mason-core";

const { agent } = await createAgent(await loadHomeConfig("/var/lib/my-agent"));
```

Both default to `~/.mason/mason`. Passing `home` to `createAgent` sets the storage location; it does **not** read
`settings.json`. To override a loaded value in code, compose the object yourself before opening. Reload the config
and reopen the agent to apply edits; a running agent does not watch the file.

## Home files

Opening an agent requires a real directory, even with inline config and `storage: "memory"`. The home is the
source of truth for the profile, skills, and dated logs the agent reads and revises. In-memory storage applies
to the conversation database, not those files. Mason creates missing home directories.

Paths are relative to the home directory:

| Path | Purpose |
| --- | --- |
| `service/settings.json` | Model selection, the optional declared-tool cap, and the optional SSH endpoint. |
| `service/data/models.json` | Provider endpoints and model definitions, in [Pi's catalog format](https://github.com/earendil-works/pi/blob/v1.5.0/packages/coding-agent/docs/models-configuration.md). |
| `service/auth.json` | Provider credentials, read by Pi. |
| `service/soul.md` | Agent instructions. |
| `service/extensions/` | Trusted executable extensions, loaded only when the host opts in. |
| `service/data/agent.sqlite` | Conversation state with default SQLite storage. |
| `service/data/files.sqlite` | Snapshots, linked-file records and answer resolutions; file IDs persist even with `storage: "memory"`. |
| `agent/` | Profile, logs, and skills. Coding tools start in `agent/workspace/`. |

If no settings file exists, `loadHomeConfig` seeds it with the default model. An existing settings file is never rewritten:

```json
{
  "provider": "ollama",
  "model": "bonsai-2:9b",
  "thinking": "off"
}
```

The supported `thinking` levels are `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, and `max`; the selected model
must support the chosen level. Mason checks the provider/model against `models.json` at startup. It does not parse
`auth.json` or `models.json` beyond using Pi's model runtime.

In code, put model selection in the `model` group with those same fields; omitted fields use the defaults above.
Unknown JSON fields and invalid settings are rejected by name. Pi's model catalog and credentials stay separate.

## Tools

A fresh conversation starts with `tool_search` and `codemode`. Coding, memory, and extension tools are deferred
by default. Extensions can list their own tools in [`visibleTools`](extensions-and-tools.md#tool-discovery) to show
them immediately, in addition to the budget.

`tools.maxDeclared` is a positive safe integer, default **2**. Raise it to declare more tools at startup, or set it
to **1** to start with search instead of both built-in discovery tools. Explicitly deferred tools and tools callable
only by other tools are not promoted by this setting or by `visibleTools`. Tools loaded by `tool_search` can take
the active list over the budget and can stay available when you reopen the same conversation.

To change only this setting in `service/settings.json`, add the `tools` field alongside any existing model fields:

```json
{ "tools": { "maxDeclared": 8 } }
```

### Foreground delegation

`delegate` is a direct model tool, discoverable through `tool_search` under the same declaration budget as other tools.
It runs sequentially in the parent turn. The child uses the parent's model and existing Pi workspace and device. It gets a fixed prompt and only the four stock coding tools and
Code Mode for composing them. It does not get memory tools, the parent's extension hooks or tools, or another
`delegate`. The limit is 20 model turns; hitting it returns `turn_limit` to the parent. Stopping the parent stops the
child and waits for it to be idle. Replay reuses the call's child and request rather than posting the task again;
this is not an exactly-once guarantee for the child tools' side effects.

The workspace is not an OS sandbox: the child uses the existing device permissions, including the coding shell's
filesystem access. For isolation, arrange the device account and mounts accordingly.

## SSH execution device

Set `ssh` in `createAgent` to run shell and workspace operations on another device. The host still runs Mason, its
extensions and services, and holds its credentials and durable state. An SSH failure does not fall back to running
commands on the host. Startup failures and interrupted shell commands report that the SSH environment is
unavailable, separately from a command timeout. SSH diagnostics are not included in tool results.

```ts
const { agent } = await createAgent({
	home: "/var/lib/mason",
	ssh: {
		host: "worker.example.net", // direct hostname or address
		hostKeyAlias: "mason-worker",
		knownHostsFile: "/etc/mason/worker_known_hosts",
		workspaceDir: "/home/worker/workspace",
	},
});
```

Provision the workspace and SSH account on the device. Add its independently verified host key under `hostKeyAlias`
(the example uses `mason-worker`) in `knownHostsFile`. The connection is lazy and non-interactive; Pi installs its
matching daemon in the device account's home as needed. Set `user`, `port` and `identityFile` as needed.
Mason uses OpenSSH without loading user or system client configuration, so those files cannot add host-key
authorities or forward the host's environment. SSH config aliases, jump hosts, custom SSH configs, and custom SSH
programs are not supported. Use a trusted OpenSSH client on the host's `PATH`, a host-owned known-hosts file, and a
dedicated device identity. Without `ssh`,
Mason uses its local Pi device as before. SSH alone is not a guarantee of isolation: keep host state and credentials
off the device and out of shared mounts, and restrict network access from the device to the host. Mason does not
start or stop the device.

Cancelling a run does not cancel Pi's in-progress SSH detection or daemon deployment. Closing Mason prevents a
later daemon launch, but those startup subprocesses can remain until Pi's transport timeouts. Command timeouts apply
to the command, not to connection startup.

An application that reads `loadHomeConfig` — the TUI example among them — can name the endpoint in
`service/settings.json` instead of in code, so a deployer or a local acceptance run selects the device without a
rebuild:

```json
{
	"ssh": {
		"host": "127.0.0.1",
		"port": 2222,
		"user": "mason",
		"identityFile": "/keys/client",
		"knownHostsFile": "/keys/known_hosts",
		"hostKeyAlias": "mason-worker",
		"workspaceDir": "/workspace"
	}
}
```

The block requires `host`, `hostKeyAlias`, `knownHostsFile` and `workspaceDir`, and accepts `port`, `user`,
and `identityFile`; any other field is refused by name. Every field refuses control characters; `host`,
`hostKeyAlias` and `user` also refuse whitespace and a leading `-`, and the three path fields must be absolute and
may not contain a double quote. `binary` and `loginShell` stay in trusted code. Without the block the application
uses the local device, as before.

## A disposable test device

`test/podman-device.sh` proves this slice on one machine with rootless Podman. It builds a small Ubuntu 24.04 image
with `sshd` and `python3`, generates a throwaway device key, a client key and `known_hosts`, publishes `sshd` on a free
loopback port, and mounts one empty directory as `/workspace`. Mason's home, its durable state and the client key stay
in a host directory the container never sees; only the device's own host key is mounted into it. The script removes
the container, the keys and the workspace on exit and keeps the image cached for the next run; it refuses a rootful
Podman, where the boundary under test would not exist. It needs Node 26, Podman and an OpenSSH client.

```sh
bash packages/mason-core/test/podman-device.sh
```

It runs three scripted sessions: describe the device and stage an upload, confirm the upload by digest and stop the
container during a running command, then reopen Mason while the device is still stopped. It checks where the tool
ran, that it could not see Mason's home, that SQLite stayed in the host home, and that both the interrupted command
and a later connection attempt report unavailability without running on the host or losing conversation history. Pass `--serve` to keep the device up
and print a `MASON_HOME` whose `settings.json` names it, for starting the TUI by hand:

```sh
bash packages/mason-core/test/podman-device.sh --serve
MASON_HOME=/tmp/.../host npm run tui --prefix packages/mason-core
```

This is a transport and workspace proof on one machine. It makes no claim of host isolation, and the endpoint stays
optional: an agent opened without `ssh` still runs on the local device.

## File transfer

Set `files` in code when opening the agent. Each option takes a positive safe integer.

| Option | Default | Meaning |
| --- | ---: | --- |
| `files.maxFileBytes` | 25 MiB | Largest upload, submitted snapshot, or exported file (up to 256 MiB). |
| `files.maxMessageFiles` | 10 | Most distinct references per message; repeat markers count once. |
| `files.maxMessageBytes` | 100 MiB | Total bytes allowed across distinct snapshots in a message. |
| `files.retentionDays` | 90 | Days after storage before `files.get` reports expiry (up to 365,000). |

Changing retention affects new snapshots only. Mason reclaims expired bytes at startup and periodically while open;
it retains metadata so IDs in old answers still report expiry. File IDs stay scoped to the agent home. Linked files
count toward `maxMessageFiles`, but not snapshot size or expiry limits; their source controls access and availability.

Transfer uses the same Pi device as the tools. The device needs `python3` on `PATH` and POSIX descriptor-relative
file operations to open each export path component without following symlinks. If the device cannot do this,
Mason refuses the transfer rather than falling back to an unchecked read.

## Context and memory revision

These are TypeScript options only. Tune them if maintenance runs too often or the agent reaches the model's
context limit before it can summarize. The used-token and remaining-token thresholds are alternatives: the first
one reached triggers that stage.

| Option | Default | When it matters |
| --- | ---: | --- |
| `maintenance.softUsedTokens` | 250,000 | Start maintenance after this many used tokens. |
| `maintenance.softRemainingTokens` | 32,000 | Start maintenance when this few context tokens remain. |
| `maintenance.hardUsedTokens` | 300,000 | Block on compaction at this many used tokens. |
| `maintenance.hardRemainingTokens` | 16,000 | Block on compaction when this few context tokens remain. |
| `maintenance.keepRecentTokens` | 20,000 | Keep this many recent tokens out of the summary. |
| `revise` | `true` | Set `false` to skip automatic memory revision, not compaction. |
| `revisionMaxTurns` | 20 | Cap the number of model turns in a revision. |

Token thresholds and the revision turn limit must be positive safe integers. Soft thresholds must trigger before hard
thresholds. See [the package entry point](../index.ts) for the full startup configuration.

## Startup options

| `createAgent` option | Where to set it | Purpose |
| --- | --- | --- |
| `home`, `name` | Code | Choose a home path, or a name under `~/.mason` when no path is supplied. |
| `model` | Code or home JSON | Pick the provider, model, and thinking level. In JSON these are top-level fields. |
| `tools` | Code or home JSON | Tune the initial tool declarations. |
| `soul` | Code | Seed the instructions when the home has no soul file. Edit the existing soul file to change it. |
| `storage` | Code | Use SQLite by default, or keep conversation state in memory. |
| `faux` | Code | Use a scripted model for offline runs. |
| `files` | Code | Set the file-transfer size, count, and retention limits. |
| `ssh` | Code or home JSON | Use a separate [SSH device](#ssh-execution-device) for tools and workspace I/O. |
| `maintenance`, `revise`, `revisionMaxTurns` | Code | Set context and revision policies. |
| `extensions` | Code or trusted home modules | Register [tools and services](extensions-and-tools.md#extensions-from-a-home). |
| `eventFilter` | Code | Select a [Pi classifier for service events](extensions-and-tools.md#optional-event-filter). |

Keep credentials out of `settings.json`. For example, set a catalog entry's `apiKey` to `"$PROVIDER_API_KEY"`
and provide that environment variable outside the repository. Don't commit credentials, homes, or transcripts.
Live providers receive conversation content.
