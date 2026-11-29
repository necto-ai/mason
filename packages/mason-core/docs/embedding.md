# Embed Mason

Install `mason-core` and import from its package entry point. Node.js 26.4 or newer is required.

```sh
npm install mason-core @earendil-works/chord
```

Open an agent and submit one turn offline, without credentials or a model server:

```ts
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createAgent } from "mason-core";

const { agent } = await createAgent({ name: "offline-demo", faux: true, storage: "memory" });
try {
  const submission = await agent.submit("Hello, Mason.", "followUp");
  const result = await submission.wait(BACKGROUND_CONTEXT);
  console.log(result.status); // done
} finally {
  await agent.close();
}
```

This uses a scripted model and writes no conversation state to disk. It still creates startup files under
`~/.mason/offline-demo`. For a real agent, omit `faux` and use the default SQLite storage. Pass a distinct
`home` for each independent agent; reopening the same home resumes its conversation.
See [Configuration](configuration.md) to choose a model or load settings from a home.

## Submit and observe

`agent.submit(text, "followUp")` admits input and returns a submission; it does not wait for the turn to finish. Call
`submission.wait(context)` when the caller needs the outcome. A Chord context controls cancellation and tracing; use
`BACKGROUND_CONTEXT` for a non-canceling wait. Use `"steer"` instead of `"followUp"` to queue input at the next
tool or final boundary while a run is active.

Use `agent.entries(limit?)` for an ascending transcript read (50 entries by default). For live state, call
`const watch = await agent.watch()`, render `watch.value`, and start updates with `watch.start(listener)`. The watched
view includes transcript entries and live, inbox, and usage documents. Always `await agent.close()` during shutdown.
See [the terminal chat example](../../../examples/tui/main.mts) for a client that renders this view.

Mason's default tools can inspect and edit the agent workspace. They run with the process's operating-system
permissions; the workspace is not a sandbox. Load only trusted extensions and do not send sensitive conversation data
to providers you do not trust. See [Extensions and tools](extensions-and-tools.md).
