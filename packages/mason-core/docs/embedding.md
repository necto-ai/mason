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

## Transfer files

```ts
const upload = await agent.files.put({
  name: "measurements.csv",
  mediaType: "text/csv",
  bytes: new TextEncoder().encode("voltage\n4.2\n"),
});
const submission = await agent.submit(`Summarize [file:${upload.id}]`, "followUp");
```

`put` returns `{ id, name, mediaType, size }` and stores a copy of the supplied `Uint8Array`. The media type
is optional and defaults to `application/octet-stream`. Reference the exact ID in prose; Mason validates all
distinct references before admitting the submission. It keeps the original markers in the transcript and
substitutes verified device paths under `inbox/` only in model input. A file that cannot be staged later is
shown to the model as `[file unavailable]`. Attachment limits apply to each submitted message, even when
several submissions arrive at the same model request.

An answer can explicitly attach a workspace file with `[file:out/<relative-path>]`. Each path segment must
use only ASCII letters, digits, dots, underscores, or hyphens, and cannot be `.` or `..`. Inline and fenced
code, Markdown links, and plain paths are not attachments. Symlinks and non-regular files are refused.

A completed attachment is `[file pending]` until Mason has committed a resolution. Observe `agent.watch()`
for `[file:<id>]` or `[file unavailable]` in the completed answer; `agent.entries()` uses the same projection.
`submission.wait()` tells you the turn answered, not that its attachments are ready. Download with
`await agent.files.get(id)`, which returns the metadata and `bytes`. It reads the answer's immutable snapshot,
not the agent's current file. `FileTransferError.code` distinguishes `missing`, `expired`, `corrupt`, and
`limit`. Expiry does not rewrite history or remove device copies. See [Configuration](configuration.md#file-transfer)
for limits and device requirements.

**File IDs are not authorization.** The embedding application must check whether a user may reference and
retrieve each ID and supply its own transport. A staged copy remains readable on the workspace device until it is manually removed. Use independent agent homes and
workspaces for users who should not be able to read each other’s files. `agent.conversation` is the raw Pi interface;
use `watch` and `entries` for the public attachment view. See the [offline file example](../../../examples/files/main.mts).

### Link an external file

```ts
// Trusted integration code, not a model tool. Use a stable, non-secret source key.
const { id } = await agent.files.link({ source: "reports:quarterly", name: "quarterly.csv", size: 1024 });
// Hand off [file:<id>], never a source key, credential, or signed link.
const file = await agent.files.resolve(id);
if (file.kind === "link") {
  await file.open((source) => reader.openAtSource(source)); // reader uses the consumer's existing authorization
} else {
  const { bytes } = await agent.files.get(id);
  // Use the immutable snapshot bytes.
}
```

Registration and resolution do no source I/O. `open` hands the registered key to trusted consumer code;
that code must authorize and open directly at the source, not pass the key or a private URL to chat, or use
Mason as a download proxy. `open` reports a rejected provider call as `unavailable` without exposing its
error. `get` rejects link IDs with `linked`. A link's name, size, and media type are display metadata recorded
at registration; the source controls current contents and availability. Linked IDs survive restarts, aren't staged
or expired as snapshots, and remain opaque markers in model input. See the [fake-source example](../../../examples/linked-file/main.mts).

Mason's default tools can inspect and edit the agent workspace. They run with the process's operating-system
permissions; the workspace is not a sandbox. Load only trusted extensions and do not send sensitive conversation data
to providers you do not trust. See [Extensions and tools](extensions-and-tools.md).
