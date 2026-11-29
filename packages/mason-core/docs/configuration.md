# Configuration

Use an inline object when your application owns the configuration. Use `loadHomeConfig(home?)` when you want
someone to edit JSON without changing the application. Both pass the same startup options to `createAgent`.

```ts
import { createAgent } from "mason-core";

const { agent } = await createAgent({ tools: { maxDeclared: 8 } });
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

Paths are relative to the home directory:

| Path | Purpose |
| --- | --- |
| `service/settings.json` | Model selection and optional declared-tool cap. |
| `service/data/models.json` | Provider endpoints and model definitions, in [Pi's catalog format](https://github.com/earendil-works/pi/blob/v1.5.0/packages/coding-agent/docs/models-configuration.md). |
| `service/auth.json` | Provider credentials, read by Pi. |
| `service/soul.md` | Agent instructions. |
| `service/data/agent.sqlite` | Conversation state with default SQLite storage. |
| `agent/` | Profile, logs, and skills. Coding tools start in `agent/workspace/`. |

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

## Tool declaration budget

`tools.maxDeclared` is a positive safe integer, default **12**. Raise it if the model needs more tools on its first
request; lower it if tool definitions take up too much context. The budget includes `tool_search`: at **1**, a
fresh conversation starts with only search. Deferred tools can be loaded by search even when it takes the active
list over the initial limit. Loaded tools can stay available when you reopen the same conversation. Raising the
budget does not promote explicitly deferred tools. Tools callable only by other tools do not count toward it.

To change only this setting in `service/settings.json`, add the `tools` field alongside any existing model fields:

```json
{ "tools": { "maxDeclared": 8 } }
```

## Context and memory revision

These are TypeScript options only. Tune them if maintenance runs too often or the agent reaches the model's
context limit before it can summarize. The used-token and remaining-token thresholds are alternatives: the first
one reached triggers that stage.

| Option | Default | When it matters |
| --- | ---: | --- |
| `maintenance.softUsedTokens` | 250,000 | Start maintenance after this many used tokens. |
| `maintenance.softRemainingTokens` | 32,000 | Start maintenance when this few context tokens remain. |
| `maintenance.hardUsedTokens` | 300,000 | Block on compaction at this many used tokens. |
| `maintenance.hardRemainingTokens` | 16,000 | Block on compaction when this few context tokens remain. |
| `maintenance.keepRecentTokens` | 20,000 | Keep this many recent tokens out of the summary. |
| `revise` | `true` | Set `false` to skip automatic memory revision, not compaction. |
| `revisionMaxTurns` | 20 | Cap the number of model turns in a revision. |

Token thresholds and the revision turn limit must be positive safe integers. Soft thresholds must trigger before hard
thresholds. See [the package entry point](../index.ts) for the full startup configuration.

Keep credentials out of `settings.json`. For example, set a catalog entry's `apiKey` to `"$PROVIDER_API_KEY"`
and provide that environment variable outside the repository. Don't commit credentials, homes, or transcripts.
Live providers receive conversation content.
