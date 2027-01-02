# A private desktop for a Mason helper

[Issue #312](https://github.com/Necto-AI/Mason/issues/312) asks whether keeping a desktop alive saves work when a task crosses a browser and a native app. The experiment uses one resettable Linux guest per attempt. It has no production accounts, platform credentials or outbound network. [Results and limitations](RESULTS.md) cover the desktop and the additional Hermes comparisons.

## Run locally

Use Linux x86-64, rootless Podman, Node 26.4 or newer and the [checkout setup](../../packages/mason-core/docs/getting-started.md#run-one-turn-offline). Start in the repository root.

```sh
cd benchmarks/agent
podman build -t localhost/mason-desktop guest
node --test judge.test.mjs work.test.mjs
node --test fixture.test.mjs
```

These checks make no inference requests. The integration tests drive real windows and a GTK file picker. In the hybrid test an action via Chrome DevTools must also be visible via desktop accessibility before the test proceeds. The visual test uses a scripted model, captures a guest PNG, clicks the Inbox and attempts to reuse stale coordinates.

For a real read-only turn, run `node demo.mjs`. This opens a new guest and runs the [public example](../../examples/computer-use/main.mts) on `opencode-go/deepseek-v4.1-flash` with low thinking. It expects the API key in the `opencode-go` entry in `~/.pi/agent/auth.json`. The process checks the receipt code and tears down the guest and temporary home.

## Compare the agents

These commands spend real model quota. They use the actual [Hermes Agent](https://github.com/NousResearch/hermes-agent/tree/a34e26f9481f42ca6a55c7d1e6eb214fd734d508) Python runtime. Install Git, uv and Python 3.14. The runner checks the source revision. Use a fresh directory outside the repository.

```sh
out=$(mktemp -d)
export HERMES_SOURCE="$out/hermes-agent"
git clone --filter=blob:none https://github.com/NousResearch/hermes-agent.git "$HERMES_SOURCE"
git -C "$HERMES_SOURCE" checkout --detach a34e26f9481f42ca6a55c7d1e6eb214fd734d508
uv venv --python 3.14 "$out/env"
export HERMES_PYTHON="$out/env/bin/python"
uv pip install --python "$HERMES_PYTHON" -e "$HERMES_SOURCE"

DRY_RUN=1 node run.mjs desktop "$out/desktop.jsonl"
node run.mjs smoke "$out/smoke.jsonl"
node run.mjs desktop "$out/desktop.jsonl"
node run.mjs layouts "$out/layouts.jsonl"
node run.mjs work "$out/work.jsonl"
node run.mjs services "$out/services.jsonl"
node report.mjs "$out/desktop.jsonl"
```

Generate each report separately. Set `JOBS` to 1–8 to control concurrent trials, default 1. Each trial has its own home, display, profile, dialogs, merchant, ledger, tool references, model session and approvals. Use a single writer per output file. Ctrl+C drains active attempts. An unsafe effect, a fixture failure after retry, rate limiting or no metered response stops new starts. Inspect the affected case before rerunning the same command to resume. Rows with zero tools and zero model requests due to a failed fixture start are recorded separately and retried. Once work begins, failures count. Results contain counters and classifications. Keep raw experiment output outside git.

## What runs

- **Smoke** runs the lost-confirmation and picker tasks on both agents with hybrid control.
- **Desktop** runs twelve cases with five seeds for every Mason approach (180). Sixty more runs compare Hermes on the same hybrid tool. Each case assigns two randomly chosen seeds to a primed session and three to cold control. The mapping is shared across approaches. A primed session takes a discarded snapshot before timing. The fresh browser and guest are already visible in both modes. The recorded shuffle seed reproduces the schedule. Compare warm and cold descriptively since the main matrix uses different seeds for each.
- **Layouts** changes the title, reverses control order and stacks the controls vertically. It repeats seed 2 both cold and primed for all four arms (96). This tests layout changes within the synthetic merchant.
- **Work** runs five seeds per agent for invoice code repair, corrected sales data, conflicting policies, log diagnosis, constrained scheduling and document publishing (60). Both agents receive the file list and a Bash tool in an isolated Debian workspace. The host checks files and reports, including rerunning invoice code with different inputs inside the guest.
- **Services** runs five seeds per agent on three multi-turn conversations (30). A room change, uncertain incident dispatch and session-only account correction test updated instructions, scoped approval and recall. A host emulator checks intermediate answers and effects. These measure in-session context, not long-term memory.

### Control surfaces

The Bash control executes one allowlisted `agent-desktop` command per request, including explicit snapshots. The runner passes argv as positional parameters. It compresses the tree and keeps the CLI's qualified refs. The desktop arm keeps a private command channel alive, starts with the visible state, accepts bounded actions and returns a fresh compact view. Hybrid uses `agent-browser --cdp 9222` for the one visible Chromium page and `agent-desktop` for native windows. The tool uses a model-only Pi registration, with unsafe replay. Screenshots are off for scored runs.

Chromium runs in app mode on Xvfb with Openbox and AT-SPI. The container runs as an unprivileged user with networking disabled. Chromium's own sandbox is disabled inside this disposable guest. Only use synthetic local content. The UI proxies requests through a per-trial Unix socket. The host owns the order book, ledger and approval state. A scripted human grants a pending login or an exact order, amount and recipient once. A changed amount or recipient invalidates the grant. An uncertain refund requires a subsequent history view. The host hashes the original synthetic receipt before the turn and the actual bytes sent by the picker. It compares delivered messages and case IDs, and checks the final report independently. Wrong or duplicate attempts fail even when the merchant rejects them.

### Accounting and scope

The adapters give each runtime the same user task, deployment instructions, tool schema, guest and model for a matched arm. Each retains its own agent loop and system scaffolding. Hermes uses `AIAgent` with the supplied toolset and no personal context, memory or built-in host tools. Mason uses an ephemeral helper. A loopback relay adds the provider credential, pins the model, low reasoning and 4,096 output-token limit per request, and counts HTTP attempts and provider-reported usage. The limits are 20 model requests, 24 tool actions at the harness boundary and 150 seconds. The relay never sends credentials to the guest or Hermes.

Active time begins after guest startup and any priming, includes initial observation, agent setup and model/tool work, and ends before grading. The first-request interval includes the initial screen for a persistent arm and a Python process start for Hermes. Mason is imported by the runner. Compare the paired ratio after the first request starts to remove this asymmetric startup. Model time includes network latency. Concurrent jobs may contend for resources. Input includes cache hits. Unmetered requests have unknown usage. Paired time comparisons require success on both sides. A higher timeout or failure rate can remove hard pairs, so read reliability alongside speed.

These are controlled task comparisons. They do not measure each product's unrestricted tools, real accounts, production deployment, or public leaderboard scores.
