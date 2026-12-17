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

## Inspect a delegated task

Use `delegate` for a self-contained workspace investigation: bulk reading, a long check or more than five
expected tool calls. Pass the objective, report format and constraints in `task`. The child is instructed not
to send, submit or take irreversible actions. Keep approval with the parent and enforce permissions on the
device and in integrations; the child uses the same shell account.

`delegate` is deferred like other tools: a codemode script finds it with `searchTools()` and calls
`await tools.delegate({ task })`. It waits in the foreground for one task-owned conversation. Its completion resumes the
calling turn exactly like another tool result, not a second wake or a background notification. The parent gets only the
final report: a short summary, changed paths, verification and blockers. The parent tool result contains up to 4,000
characters of the report, or describes why the child did not answer. The child conversation belongs to the delegate
call's owner task id: when the call is running, use `slot.taskId` from the live slot below with
`agent.harness.commit(tx => tx.scanConversations({ ownerTaskId: slot.taskId }, 1), context)`, and capture its id before
the call settles if you need it later. Pass the id to `agent.harness.conversation(id, context)`.

During execution, find the running `delegate` slot in `view.docs["pi.live"]?.nestedTools` from `agent.watch()`
(or `tools` when it was called directly). For a graph view, look up `slot.taskId` in
`(await agent.harness.watchTaskGraph(context)).value.tasks` for the kind, phase and owned conversations;
stop that watch when done. To stop only the helper, call `agent.harness.abortTask(slot.taskId, context)`.
The parent can continue. There is at most one foreground delegate at a time.

In the terminal example, Ctrl+O toggles a read-only view of the active helper's recent messages and live
tool output. Ctrl+X stops it. Neither key sends a chat message. For full history, use the child conversation's
`entries()`; `watch()` streams a window of it. Use the harness from trusted host code
only, and authorize transcript access before showing a child to a client. The child is a record of the call, not a
second chat to continue. See the [offline delegate example](../../../examples/delegate/main.mts).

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
