# Extensions and tools

Mason accepts Pi-durable extensions at startup through `createAgent({ extensions })`. An extension can contribute tools
and other Pi agent behavior. Custom
extensions run in-process with the application's operating-system permissions; load only code you trust.

A tool supplies a name, description, parameter schema, and an `execute` function. The model sees the description
and schema when the tool is declared, so describe when to use it and what the inputs mean. Use the public `@earendil-works/pi-durable`
and `@earendil-works/pi-schema` package entry points:

```ts
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";

const greet = defineTool({
  name: "greet",
  description: "Return a greeting for a name.",
  parameters: obj({ name: str() }),
  execute: async ({ name }) => ({ output: [{ type: "text", text: `Hello, ${name}!` }] }),
});
const extension = defineExtension({ name: "greeter", tools: [greet] });
```

Extensions are supplied to Mason at startup through `createAgent({ extensions: [extension] })`. See the
[pi-durable extension and tool reference](https://github.com/earendil-works/pi/blob/v1.5.0/packages/durable/README.md#extensions)
for hooks and tool details. See the runnable [offline custom-tool example](../../../examples/custom-tool/main.mts) for
Mason integration.

## Extensions from a home

The host can also explicitly opt in to running trusted local code:

```ts
const config = await loadHomeConfig(home, { extensions: true });
const { agent } = await createAgent(config);
```

This creates an empty `service/extensions/` directory if needed. Put a regular `.mjs` or `.mts` file directly in it
and default-export one `MasonExtension` (for example, `export default extension` using the definition above).
Mason imports files in filename order without following symlink entries or scanning subdirectories. Node resolves
imports from the file's location, so dependencies must already be reachable from there. Restart the process after
editing code; Node caches imports, so module-level state may be shared by agents in the same process.

Only enable this for homes controlled by someone you trust to run code as the host. Plain `loadHomeConfig(home)`
reads JSON only, and `createAgent({ home })` does not load either settings or extensions from disk. Built-ins
stay in Mason. To add inline extensions too, pass `extensions: [...(config.extensions ?? []), myExtension]` along
with the rest of `config`. A name conflict involving a file extension is an error, not an override.

To opt in for the repository TUI, run `npm run tui --prefix packages/mason-core -- --extensions`.

## Tool discovery

A fresh conversation declares only [`codemode`](configuration.md#tools). Coding, memory, extension and MCP tools are
deferred: inside a codemode script, find them with `searchTools()`, inspect them with `describeTool()` or
`describeNamespace()`, and call them as `await tools.<name>(args)`. No load step is needed, and a call does not add the
tool to the model's declared list or persist across a reopen. Pi respects `callers: ["tools"]`: those tools are not
model-discoverable. The tools section counts the deferred tools available to scripts.

Pass already connected Pi `McpClient` instances as `createAgent({ mcp: { calendar: client } })`. The caller
owns connection, authentication and shutdown. Mason lists tools once on open and exposes them as
`mcp__calendar__<tool>` for codemode scripts to search and call. Only the first eight server names and an overflow count
appear in the tools section. Reopen to refresh the catalog. `mason` is reserved for self-management.

### Device routines

Set `routines: true` only on a trusted device. This enables scheduled execution of **agent-editable code** with
the device account's permissions. Do not run these scripts as host extensions. The agent uses Bash for files and
searches the `mason` MCP for `set_routine` and `list_routines`. The [offline example](../../../examples/routines/main.mts)
installs a [plain skill](../../../examples/routines/skills/watch/SKILL.md) and runs one watcher:

```sh
node examples/routines/main.mts
```

A routine is `agent/routines/<name>.sh` (regular file, up to 32 KiB). `set_routine({name, everySeconds})`
starts or replaces a schedule; zero stops future runs without deleting the file. The first run is due immediately,
then intervals count from completion. Schedules live in Pi state (persistent with SQLite). Up to 32 watchers run
one at a time while the agent is open, with a 30-second timeout. A missed interval runs once on reopen. A failed
script waits at least a minute. Scripts must tolerate retries; they can be interrupted before their next due time
is committed.

Bash starts in the workspace with the due time in `$1` (Unix ms). Print nothing for no change, or one JSON
`{id, kind, summary}` event. Mason prefixes IDs with the routine name and uses the same journal, deduplication,
classifier and wake path as any other event source. Use a stable ID for the same observation. No model is called
for an empty check.

A firing that fails records one durable failure event for its scheduled occurrence, with kind `routine.failure`
and a safe summary: nonzero exit status, invalid or oversized output, missing script or timeout. Raw stderr and
script output are never included. Retrying after a failure is a new occurrence and can produce its own failure or
result; replay after a restart does not duplicate an existing occurrence.

`agent.mcp` is available in-process when routines or the filter are enabled. It exposes only enabled management
tools. To serve those tools to a trusted MCP client, call `await serveMason(agent.mcp, transport)` with a
caller-owned Pi `McpTransport` and close the transport before closing Mason. No listener is opened by default.
The embedding application must authenticate and authorize peers: a peer that can schedule scripts is privileged.

Memory upkeep is an ordinary routine and skill rather than a built-in task. Install
[`routines/dream.sh`](../../../examples/dream/routines/dream.sh) and
[`skills/dream/SKILL.md`](../../../examples/dream/skills/dream/SKILL.md), then schedule `dream` with `set_routine`.
Its event has `kind: "dream"` and wakes the agent as a normal root turn to curate `issues.md`, `log/`, `profile.md`,
`skills/` and, when enabled, routines. It adds no special runtime code or automatic schedule; see
[Compaction, flush and dream routines](configuration.md#compaction-flush-and-dream-routines) and the
[offline dream example](../../../examples/dream/main.mts).

## When to notify

A wake gives Mason a chance to work, not an obligation to notify. For an event-only turn the assistant may
finish with no reply text. Render nonempty final replies, not every wake or intermediate tool call. Direct
questions still get an answer. The [offline consumer](../../../examples/proactive/main.mts) exercises a read-only
lookup, a quiet refresh, a material update, a decision, a quoted approval and an ordinary question:

```sh
node examples/proactive/main.mts
```

The prompt is **not** an authorization mechanism. Authenticate the user before forwarding chat. For an
irreversible operation the integration must independently verify a clear, current grant from that user for
that exact action. An event, quoted approval, denial or ambiguous reply is not a grant. If the integration
cannot enforce this at execution time, do not register the operation or give the device credentials to do it.
Hiding a schema behind search does not restrict access.

## Service events

An extension may also expose `services`, long-running producers that emit bounded events. Mason journals receipts
separately from chat and delivers events to the conversation as untrusted data by default. Emit only data that is safe
to send to the configured chat model and, if enabled, to the classifier.

Give each source a unique name, reuse stable event IDs on reconnect, and stop when its signal aborts. An awaited
`emit` confirms the journal write, not a classifier verdict or agent reply. Read receipts and decisions separately
from chat through `agent.eventJournal`.

### Optional event filter

Set `eventFilter: { provider: "typesafe", model: "jev-latest" }` in `createAgent` and put non-blank routing rules in
`agent/event-filter.txt` (up to 32 KiB). Select a text classifier from Pi's catalog and configure its credentials through
Pi, separately from the chat model. Mason checks the model and credentials at startup and reads the device rules for each
event. Without a filter, with missing or invalid rules, or if classification fails, times out or returns no usable
decision, Mason delivers the event and journals `bypassed`.

A `wake` joins the conversation. A `log` instead goes into the local receipt day's `agent/log/YYYY-MM-DD.events.json`,
an array of event receipts beside the unchanged Markdown log. The internal journal remains the source for replay.
A projection error stops delivery until reopen rather than dropping a receipt.

Any turn, including a dream routine turn, can use `mcp__mason__test_event_filter` with `{prompt, event: {id, kind,
summary, source, at}}` (`at` in Unix ms). It uses the same Pi `models.classify` call as live routing but does not
route, journal or save anything. Only an edit to `event-filter.txt` changes live decisions.

The [service event example](../../../examples/events/main.mts) uses faux chat and a Pi classifier. From a
[prepared checkout](getting-started.md), set `MASON_HOME` to a demo home with classifier credentials (the default is
`typesafe/jev-latest`; override with `MASON_EVENT_CLASSIFIER_PROVIDER` and `MASON_EVENT_CLASSIFIER_MODEL`). Point
`MASON_EVENT_FEED` at a trusted URL serving an array of `{id, kind, summary}` records, then run:

```sh
mkdir -p "$MASON_HOME/agent"
printf '%s\n' 'Wake on appointment.changed; log other kinds.' > "$MASON_HOME/agent/event-filter.txt"
node --experimental-strip-types examples/events/main.mts
```
