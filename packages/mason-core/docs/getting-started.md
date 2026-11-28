# Getting started

## Run one turn offline

Use a checkout of Mason on Linux with Node.js 26.4 or newer and npm. Run these commands from the repository root.
Mason runs TypeScript from source; there's no build step.

1. Install the locked dependencies. This step may need internet access.

   ```sh
   npm ci --prefix packages/mason-core
   ```

2. In a fresh checkout, link those same dependencies at the root. The package owns the install, but Node resolves
   imports in the root-level examples and check script from where those files live. Leave an existing
   `node_modules` alone; if it has stale dependencies, use a fresh checkout.

   ```sh
   if [ ! -e node_modules ] && [ ! -L node_modules ]; then
     ln -s packages/mason-core/node_modules node_modules
   fi
   ```

3. Run the [offline check](../../../scripts/check.mts).

   ```sh
   npm run check --prefix packages/mason-core
   ```

   Look for `turn: done`, `pi.tool-result`, and a final `pi.assistant`. The check runs a scripted model against a
   throwaway profile file and verifies that the memory tool read it. It uses a temporary home and in-memory
   conversation storage, not your own agent. No model server, credentials, or model download are needed.

## Chat in a terminal

The [TUI example](../../../examples/tui/main.mts) uses a real model. For the default setup, have
[Ollama](https://docs.ollama.com/api/openai-compatibility) serving at `http://127.0.0.1:11434/v1` with
[`bonsai-2:9b`](https://ollama.com/library/bonsai-2:9b) already available. Mason does not start Ollama or download the
model. The default local endpoint needs no secret.

```sh
npm run tui --prefix packages/mason-core
```

Type a message and press Enter. A live run works when you see an assistant reply below your message. Press Ctrl+C to
close the agent. The TUI uses `~/.mason/tui` unless you set `MASON_HOME`; it writes a SQLite transcript there and
reopens it next time. Use a dedicated home when trying a different provider so you don't reuse an existing transcript.

## Configure a home

Paths below are relative to the home. Mason creates the home directories and seeds missing settings, catalog, and
soul files when it opens the agent; it leaves existing files in place.

| Path | What it holds |
| --- | --- |
| `service/settings.json` | Model choice: `provider`, `model`, `thinking`. Defaults: `ollama`, `bonsai-2:9b`, `off`. |
| `service/data/models.json` | Provider endpoints and model definitions, in [Pi's catalog format](https://github.com/earendil-works/pi/blob/v1.5.0/packages/coding-agent/docs/models-configuration.md). |
| `service/auth.json` | Provider credentials, read by Pi. |
| `service/soul.md` | The agent's instructions. |
| `service/data/agent.sqlite` | Conversation state with the default SQLite storage. |
| `agent/` | Profile, logs and skills; coding tools start in `agent/workspace/`. That directory is a working directory, not a sandbox. |

For a different model, edit the catalog and select the corresponding provider and model IDs in `settings.json`.
If the home is new, you can start the TUI and exit without sending a message to seed the default files.
See [settings validation](../src/settings.ts) for the accepted thinking levels; live startup rejects unknown models
and thinking levels the selected model doesn't support. Restart to apply model or settings changes; there is no model
switch in the TUI.

If the provider needs a key, keep it out of `settings.json` (unknown fields are rejected). For example, a provider's
`apiKey` in `models.json` can reference an environment variable as `"$PROVIDER_API_KEY"`, set outside the repo.
Don't commit credentials, homes, or transcripts. Live providers receive conversation content.

## Embed Mason

For your own project, run `npm install mason-core` and import `createAgent` from `mason-core`.
The examples in this checkout use the [source entry point](../index.ts) and don't need a connector.

1. Open with `const { agent, settings } = await createAgent({ home })`. If you omit `home`, the package uses
   `~/.mason/<name>` (`name` defaults to `mason`); only the examples read `MASON_HOME`. Pass `soul` to seed a new
   soul file. For offline tests, pass `faux: true` or a script of replies and tool calls, and
   `storage: "memory"` to keep conversation state in memory. The home files are still created.
2. Call `await agent.submit(text, "followUp")` to admit input, not wait for an answer. A follow-up waits for a busy
   run to finish; use `"steer"` to add input at the next tool or final boundary. To wait for the outcome, call
   `submission.wait(context)` with a Chord context as in the [offline check](../../../scripts/check.mts). Check the
   returned status rather than assuming the turn answered.
3. Use `agent.entries(limit)` for an ascending transcript read (50 entries by default). For a live client, render
   `watch.value` from `await agent.watch()`, then call `watch.start(listener)` for updates. The watched view holds
   a transcript window and documents for live state (`pi.live`), queued input (`pi.inbox`), and usage (`pi.usage`).
   See the [TUI rendering code](../../../examples/tui/main.mts) and
   [pi-durable's reference](https://github.com/earendil-works/pi/blob/v1.5.0/packages/durable/README.md) for the
   underlying view and watch types.
4. Call `await agent.close()` on shutdown, or in a `finally` block for a one-shot caller.

Mason automatically revises memory as context fills and compacts when needed. Set `revise: false` to disable
only automatic revision. Call `agent.revise()` or `agent.compact()` to admit either task independently.

To add startup extensions, pass `extensions` to `createAgent`. The [service-event example](../../../examples/events/main.mts)
shows a source that emits bounded events and a `classifyEvent` callback that selects `wake` or `logOnly`.
Receipts and decisions are available separately via `agent.eventJournal`. An omitted, failed, or timed-out classifier
passes an event through to the agent, so only emit data you're willing to put into the conversation.
