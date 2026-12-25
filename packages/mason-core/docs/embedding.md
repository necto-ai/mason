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
See [Configuration](configuration.md) to choose a model or load settings from a home. To share procedures
without sharing conversations, [attach a reviewed skill library](configuration.md#sharing-reviewed-skills-across-homes)
or run the [two-home example](../../../examples/shared-skills/main.mts).

## Prompt and deployment instructions

Mason builds one deterministic system prompt for each root run: identity from `service/soul.md` plus fixed guidance,
the device working directory, a tool map from configured capabilities, optional deployment instructions, and the
device `<memory>` block. Extensions contribute tools, hooks, tasks and services, never prompt sections.

Pass deployment-specific guidance such as `/files` conventions as `createAgent({ instructions })` or in
`service/settings.json`; it appears in one fixed `<deployment-instructions>` block. Within a run the prompt stays stable
across tool rounds, and memory and soul refresh on the next run. See
[Configuration](configuration.md#prompt-and-deployment-instructions).

## Submit and observe

`agent.submit(text, "followUp")` admits input and returns a submission; it does not wait for the turn to finish. Call
`submission.wait(context)` when the caller needs the outcome. A Chord context controls cancellation and tracing; use
`BACKGROUND_CONTEXT` for a non-canceling wait. Use `"steer"` instead of `"followUp"` to queue input at the next
tool or final boundary while a run is active.

Use `agent.entries(limit?)` for an ascending transcript read (50 entries by default). For live state, call
`const watch = await agent.watch()`, render `watch.value`, and start updates with `watch.start(listener)`. The watched
view includes transcript entries and live, inbox, and usage documents. Always `await agent.close()` during shutdown.
See [the terminal chat example](../../../examples/tui/main.mts) for a client that renders this view.

Compaction is pi-durable's: call `await agent.compact()` to summarize older active context manually. Before every
threshold, overflow or manual compaction, Mason flushes a bounded raw excerpt under `agent/log/raw/`, dated notes to
`agent/log/YYYY-MM-DD.md`, and open `issues.md` to the device memory files, so unresolved items stay in the next
request's `<memory>` block. The flush is range-keyed and idempotent; if the device or model pass fails or times out,
compaction still proceeds and a later flush covers the unflushed entries. Memory upkeep is an ordinary routine plus
skill; see [Configuration](configuration.md#compaction-flush-and-dream-routines).

## Shared files

Files are ordinary filesystem objects on the execution device, not Mason resources. A deployment may mount or
provide a shared files directory at `/files`; Mason has no file option, upload API, file store, marker syntax,
file tools or retention. Without that directory, the agent has only its ordinary bash and workspace capabilities.

The canonical reference is the relative path inside `/files`, written as an ordinary Markdown link:

```md
[Note](/files/outbox/note.txt)
```

An embedder that receives an upload places the bytes in the shared directory, for example `/files/inbox/...`, and
mentions the device path or URL in the submitted message. The agent reads it with bash like any other file. To send
a file, the agent writes or copies it into `/files` and links it in its answer. Mason stores and returns the message
text unchanged: it does not scan answers, reserve IDs, snapshot bytes or project attachments. `agent.entries()` and
`agent.watch()` expose the same plain text as committed.

The embedding application resolves `/files/<relative-path>` at render or send time against the currently configured
shared directory or backend: map it to a current public URL, serve it through its own route, or read the bytes and
send a native attachment. The contract is the canonical `/files/...` link; derived URLs are not written back into
stored history. Bytes live in the deployment's filesystem or backend. After a backend, domain or database change, the
same path resolves against the new configuration while the file exists. Renamed or deleted files follow the
filesystem and become unavailable; they are not snapshots. Versioned or immutable paths are a deployment or file
choice. Caching resolution for display is fine, but the transcript plus backend remain the source of truth.

Mason makes no version-pinning, offline-copy or storage-durability promise; the backend owns bytes, lifetime and
sharing. Authorize uploads, downloads and shared links in the embedding application. Deployment-owned instructions,
a skill or an extension describe the `/files` convention to the agent; Mason ships no built-in file prompt section.
See the [shared-files example](../../../examples/files/main.mts).

Mason's default tools can inspect and edit the agent workspace. They run with the process's operating-system
permissions; the workspace is not a sandbox. Load only trusted extensions and do not send sensitive conversation data
to providers you do not trust. See [Extensions and tools](extensions-and-tools.md).
