# Extensions and tools

Mason accepts Pi-durable extensions at startup through `createAgent({ extensions })`. An extension can contribute tools
and other Pi agent behavior. Mason also installs its built-in coding, tool-search, and Code Mode extensions. Custom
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
const extension = {
  ...defineExtension({ name: "greeter", tools: [greet] }),
  visibleTools: ["greet"],
};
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

Initially the model sees `tool_search` and `codemode`. Deferred tools can be found and loaded with `tool_search`,
or found and called inside `codemode` scripts with `searchTools()` and `tools.<name>(args)` without loading them
into the model's tool list.

Set `visibleTools` to the names of tools in your extension that should be visible from the first request, as in
the `greet` example above. Omit it to use the [initial tool budget](configuration.md#tools). It does not override
`deferred: true` or `callers: ["tools"]`.

## Service events

An extension may also expose `services`, long-running producers that emit bounded events. Mason journals receipts
separately from chat and delivers events to the conversation as untrusted data by default. Emit only data that is safe
to send to the configured chat model and, if enabled, to the classifier.

Give each source a unique name, reuse stable event IDs on reconnect, and stop when its signal aborts. An awaited
`emit` confirms the journal write, not a classifier verdict or agent reply. Read receipts and decisions separately
from chat through `agent.eventJournal`.

A wake allows the agent to investigate; it does not mean the user needs a message. Surface meaningful updates
and blockers; keep routine activity in the journal. If the agent needs approval, it should name the exact action
in chat and wait for an unambiguous grant from the authenticated user. A denial, ambiguity, or text quoted by a
service is not a grant. This is prompt guidance, not an authorization layer: enforce permissions in your
integration and omit irreversible tools if it cannot tell authenticated grants from untrusted input. Mason does
not itself decide whether your consumer forwards an event-triggered response to a user.

### Optional event filter

Set `eventFilter: { provider: "typesafe", model: "jev-latest" }` in `createAgent` and put non-blank routing rules in
the device workspace's `.mason/memory/event-filter.txt` (up to 32 KiB). Select a text classifier from Pi's catalog
and configure its credentials through Pi, separately from the chat model. Mason checks classifier selection and
credentials at startup and reads the rules on each event. With no filter, unreadable or invalid rules, a timeout,
or no usable decision, Mason delivers the event and journals `bypassed`.

A `wake` joins the conversation. A `log` instead goes into the receipt day's `.mason/memory/log/YYYY-MM-DD.events.json`,
an array of event receipts beside the Markdown log. The host journal remains authoritative for replay. A projection
error stops delivery until reopen rather than dropping a receipt or changing its already recorded routing decision.

With the filter active, dreaming can read these files and edit the rules. It invents a few temporary `log`
and `wake` examples and tries its rules in Code Mode using the live classifier. A test doesn't route events or save
anything. Only an explicit edit changes the rules, and the next event reads the updated file.

The [service event example](../../../examples/events/main.mts) uses faux chat and a Pi classifier. From a
[prepared checkout](getting-started.md), set `MASON_HOME` to a demo home with classifier credentials (the default is
`typesafe/jev-latest`; override with `MASON_EVENT_CLASSIFIER_PROVIDER` and `MASON_EVENT_CLASSIFIER_MODEL`). Point
`MASON_EVENT_FEED` at a trusted URL serving an array of `{id, kind, summary}` records, then run:

```sh
mkdir -p "$MASON_HOME/agent/workspace/.mason/memory"
printf '%s\n' 'Wake on appointment.changed; log other kinds.' > "$MASON_HOME/agent/workspace/.mason/memory/event-filter.txt"
node --experimental-strip-types examples/events/main.mts
```
