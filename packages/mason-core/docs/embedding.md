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
`home` for each independent agent. Use only one writable agent/Harness at a time per SQLite home; closing and
reopening the same home resumes its conversation.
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

## Retry a send

Use `agent.send(intent, context?)` when a caller might lose the admission response:

```ts
const intent = { intentId: "caller-generated-unique-id", text: "Hello, Mason.", mode: "followUp" } as const;
const receipt = await agent.send(intent);
```

Mint a new ID per deliberate send, even for identical text. Retain the same ID, text, mode, and attachment descriptors
for retries. For a timeout or disconnect with an unknown outcome, retry the same intent with a fresh context. IDs are
scoped to the conversation and its stored state. With SQLite, a matching retry after reopen returns the same
`submissionId` and historical attachment metadata, even if the files have expired. In-memory storage does not survive
reopen. A different payload under an admitted ID throws `SendConflictError` (`code: "send_conflict"`) without admitting
again. `replayed` indicates whether this call used a previous admission.

For a send with files, put active `[file:<id>]` markers in the text and supply `attachments` with the matching
`FileInfo` values returned by `put`: one per distinct ID, in order of first appearance. Omit the list when there
are no active file markers. Mason validates file availability, integrity and limits on first admission, not on replay.
The receipt confirms admission, not that the turn ran or that attachments were staged or will remain downloadable.
Use the normal watch and transcript APIs to observe progress.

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

Mason's default tools can inspect and edit the agent workspace. They run with the process's operating-system
permissions; the workspace is not a sandbox. Load only trusted extensions and do not send sensitive conversation data
to providers you do not trust. See [Extensions and tools](extensions-and-tools.md).
