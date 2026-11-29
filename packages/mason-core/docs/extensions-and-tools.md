# Extensions and tools

Mason accepts Pi-durable extensions at startup through `createAgent({ extensions })`. An extension can contribute tools
and other Pi agent behavior. Mason also installs its built-in coding, memory, and tool-search extensions. Custom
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

## Tool discovery

Tools outside the initial declaration budget are deferred, not disabled. The model can find and load them with
`tool_search`. See [Tools configuration](configuration.md#tools) for extension-level deferral and the initial budget.

## Service events

An extension may also expose `services`, long-running producers that emit bounded events. Mason stores event receipts
separately and optionally classifies each event as `"wake"` or `"logOnly"`. A wake submits the event to the agent as
untrusted data; a log-only result records it without interrupting the conversation. If classification throws, is
omitted, or times out, Mason passes the event through to the agent. Emit only data that is safe to include in a
conversation sent to the configured model.

Give each source a unique name, reuse stable event IDs on reconnect, and stop when its signal aborts. An awaited
`emit` confirms the journal write, not a classifier verdict or agent reply. Read receipts and decisions separately
from chat through `agent.eventJournal`.

The [service event example](../../../examples/events/main.mts) shows a polling producer and classifier. From a
[prepared checkout](getting-started.md), set `MASON_HOME` to a demo home and `MASON_EVENT_FEED` to a trusted URL
serving a JSON array of `{id, kind, summary}` records, then run:

```sh
node --experimental-strip-types examples/events/main.mts
```

`appointment.changed` wakes the example agent; other kinds are logged.
