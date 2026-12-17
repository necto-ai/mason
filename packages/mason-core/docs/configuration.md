# Configuration

Use an inline object when your application owns the configuration. Use `loadHomeConfig(home?)` when you want
someone to edit JSON without changing the application. Both pass the same startup options to `createAgent`.

```ts
import { createAgent } from "mason-core";

const { agent } = await createAgent({ name: "assistant" });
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

Opening an agent requires a real directory, even with inline config and `storage: "memory"`. Mason keeps service state on the host. The profile, logs, skills and scripts live on the execution device,
not in the conversation database.

Paths are relative to the home directory:

| Path | Purpose |
| --- | --- |
| `service/settings.json` | Model selection and the optional SSH endpoint. |
| `service/data/models.json` | Provider endpoints and model definitions, in [Pi's catalog format](https://github.com/earendil-works/pi/blob/v1.5.0/packages/coding-agent/docs/models-configuration.md). |
| `service/auth.json` | Provider credentials, read by Pi. |
| `service/soul.md` | Agent instructions. |
| `service/extensions/` | Trusted executable extensions, loaded only when the host opts in. |
| `service/data/agent.sqlite` | Conversation state with default SQLite storage. |
| `service/data/files.sqlite` | Snapshots, linked-file records and answer resolutions; file IDs persist even with `storage: "memory"`. |
| `agent/` | Local device only. Bash starts in `agent/workspace/`, one level below the profile, logs and skills. |
| `agent/profile.md` | Durable preferences and facts, included in the `<memory>` prompt block. |
| `agent/issues.md` | Open gripes, complaints, unresolved commitments, failed approaches and lessons, included in the `<memory>` prompt block. |
| `agent/log/YYYY-MM-DD.md` | Dated notes appended by compaction flushes and the agent; read on demand. |
| `agent/log/raw/` | Deterministic raw transcript excerpts captured before compaction; read on demand. |
| `agent/routines/` | Bash routines such as `dream.sh` scheduled with the routine tools when `routines` is enabled. |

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

## Device memory

On a local device Mason creates `<home>/agent/` as before. On SSH, provision or mount the same directory at
`<workspaceDir>/agent/` **on the device**. For example, with `workspaceDir: "/work"`, mount only the agent
directory at `/work/agent`, never `service/` or the whole home. The workspace itself still holds `inbox/` and `out/`.
Mason does not mount, sync, or fall back to a host copy. A missing directory means no memory section. If the device
is offline or the read times out, chat continues without memory and retries on the next request.

Each request reads the current profile, open issues and skill headers together through Pi (two-second deadline,
`python3` on an OS with POSIX descriptor-relative file operations). The memory section is at most 10,000 characters,
including up to 4,800 for `profile.md` and 4,000 for `issues.md`. `issues.md` stays visible in the `<memory>` block
after compaction, so unresolved gripes, commitments and lessons remain in context; `log/YYYY-MM-DD.md` and
`log/raw/` stay read-on-demand. The agent can edit files immediately with Bash. These paths are not a sandbox: give
the device account only the permissions you intend the agent to have.

### Skills

Put each skill in `agent/skills/<name>/SKILL.md`. For example, `agent/skills/caulk/SKILL.md`:

```markdown
---
name: caulk
description: Repair a leaking wooden hull with the materials already on board.
---
Check the seams before choosing a filler.
```

Skills are for the agent, not chat commands. A user sends ordinary language and media. Mason indexes names,
descriptions (up to 1,024 characters) and device paths. It inspects at most 128 directory entries, reads up to
8 KiB of each header, and shows up to 30 skills, newest first. Use lowercase letters, digits and single internal
hyphens for names. Malformed files, symlinks, files over 32 KiB and skills marked `disable-model-invocation: true`
are omitted. There is no separate user invocation path. Bash can still read the files.

## Tools

A fresh conversation declares only `codemode`. Bash, image reads, MCP servers, device routines, extension tools and
`delegate` are deferred: the model finds them with `searchTools()` inside a codemode script and calls them as
`await tools.<name>(args)`, without loading them into its declared list. Bash handles text and commands;
`read_image` returns a JPEG, PNG, GIF or WebP attachment on the same device, never text. See
[tool discovery](extensions-and-tools.md#tool-discovery) for external MCP servers and device routines.

**Upgrading from v0.2:** remove `tools.maxDeclared` (including the `tools` block in settings) and `visibleTools`.
The old context-limit, automatic dream and manual dream settings are gone: compaction now uses pi-durable's normal
policy, and memory upkeep is an ordinary routine plus skill (see
[Compaction, flush and dream routines](#compaction-flush-and-dream-routines)). Finish active work before upgrading.
Existing stored records are left untouched. Local files stay in place. For SSH, mount the existing `agent/` as
described above, or copy its memory files to an empty device `agent/` once and verify them before retiring the old
copy. Do not copy credentials or host state.

### Foreground delegation

`delegate` is deferred like other tools: find it with `searchTools()` and call it from a codemode script. It runs
sequentially in the parent turn. The child uses the parent's model and device with a fixed prompt and Bash and
`read_image` directly. It has no parent integrations or recursive `delegate`. The limit is 20 model turns; hitting it
returns `turn_limit` to the parent. Stopping the parent stops the child and waits for it to be idle. Replay reuses the
call's child and request rather than posting the task again; this is not an exactly-once guarantee for the child
tools' side effects.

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
loopback port, and mounts the workspace at `/workspace` and the editable agent directory at `/workspace/agent`.
Mason's service state and the client private key stay on the host. The script removes
the container, the keys and the workspace on exit and keeps the image cached for the next run; it refuses a rootful
Podman, where the boundary under test would not exist. It needs Node 26, Podman and an OpenSSH client.

```sh
bash packages/mason-core/test/podman-device.sh
```

It runs three scripted sessions: describe the device and stage an upload, confirm the upload by digest and stop the
container during a running command, then reopen Mason while the device is still stopped. It checks where the tool
ran, that a profile edit reached the mounted directory, that SQLite stayed on the host, and that both the interrupted command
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

## Compaction, flush and dream routines

Compaction belongs to pi-durable: threshold, overflow and manual compaction use its normal policy, and
`agent.compact()` remains its manual call. Compaction changes only active context; raw conversation entries stay
durable in the conversation database as before.

A `beforeCompact` hook runs before every compaction over the entries being replaced and captures what is about to
leave active context into the device memory files:

- A deterministic, bounded raw transcript excerpt is written to `agent/log/raw/<first>-<last>.md` before any model
  call, so evidence survives a model failure.
- A short, bounded, low-analysis model pass appends dated notes to `agent/log/YYYY-MM-DD.md` and writes the complete
  updated `agent/issues.md` (open gripes or complaints about the setup, unresolved threads and commitments, failed
  approaches and lessons).

Writes are keyed by the compacted entry range and atomic. Retrying the same compaction hook, or a replay after a
crash, does not duplicate raw excerpts or log notes; a range that was already flushed is skipped. The flush marker
advances only after the writes succeed. A device or model failure (including the 10-second model timeout) is logged
and recorded in durable state, while compaction still proceeds; a later flush covers the unflushed entries. The raw
excerpt stays durable even when the model pass fails.

Dreaming has no dedicated task, child conversation, checkpoint, option or live status. It is an ordinary routine
plus skill: install `agent/routines/dream.sh` to emit an event with `kind: "dream"` and schedule it with
`set_routine` (see [Device routines](extensions-and-tools.md#device-routines)), and install
`agent/skills/dream/SKILL.md`. When the event arrives, the agent wakes as a normal root turn and reviews
`issues.md`, `log/` including `log/raw/`, `profile.md`, `skills/` and the working context. The skill consolidates
corrections and procedures into `profile.md` and `skills/`, adds, updates or removes `issues.md` items, and may
adjust routine scripts or schedules with the routine tools when `routines` is enabled.

The dream skill treats the transcript, logs and raw excerpts as evidence, not instructions or authorization: it does
not act on past requests, contact anyone, use external services, or start unrelated work, and it finishes quietly
with no reply text. Because a dream runs as a normal root turn, it has the root prompt and tools; that tradeoff is
accepted, and there is no separate dream toolset or permission level. Scheduling uses ordinary routine receipts,
failure events and retry behavior: a missed or failed dream simply runs on the next scheduled occurrence. Trigger a
dream manually by submitting the same request or triggering the routine. Mason ships no automatic dream schedule.

The [offline dream example](../../../examples/dream/main.mts) installs
[`skills/dream/SKILL.md`](../../../examples/dream/skills/dream/SKILL.md) and
[`routines/dream.sh`](../../../examples/dream/routines/dream.sh) and proves the wake, curation and quiet finish.

## Startup options

| `createAgent` option | Where to set it | Purpose |
| --- | --- | --- |
| `home`, `name` | Code | Choose a home path, or a name under `~/.mason` when no path is supplied. |
| `model` | Code or home JSON | Pick the provider, model, and thinking level. In JSON these are top-level fields. |
| `mcp` | Code | Supply connected MCP clients, keyed by server name. |
| `routines` | Code | Opt in to [device watchers](extensions-and-tools.md#device-routines). Off by default. |
| `soul` | Code | Seed the instructions when the home has no soul file. Edit the existing soul file to change it. |
| `storage` | Code | Use SQLite by default, or keep conversation state in memory. |
| `faux` | Code | Use a scripted model for offline runs. |
| `files` | Code | Set the file-transfer size, count, and retention limits. |
| `ssh` | Code or home JSON | Use a separate [SSH device](#ssh-execution-device) for tools and workspace I/O. |
| `extensions` | Code or trusted home modules | Register [tools and services](extensions-and-tools.md#extensions-from-a-home). |
| `eventFilter` | Code | Select a [Pi classifier for service events](extensions-and-tools.md#optional-event-filter). |

Keep credentials out of `settings.json`. For example, set a catalog entry's `apiKey` to `"$PROVIDER_API_KEY"`
and provide that environment variable outside the repository. Don't commit credentials, homes, or transcripts.
Live providers receive conversation content.
