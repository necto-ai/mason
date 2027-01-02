# A private desktop for a Mason helper

[Issue #312](https://github.com/Necto-AI/Mason/issues/312) asks whether keeping a desktop alive saves work when a task crosses a browser and a native app. The experiment uses one resettable Linux guest per attempt. It has no production accounts, platform credentials or outbound network. [Results and limitations](RESULTS.md) cover the desktop and the additional Hermes comparisons.

## Run locally

Use Linux x86-64, rootless Podman, Node 26.4 or newer and the [checkout setup](../../packages/mason-core/docs/getting-started.md#run-one-turn-offline). Start in the repository root.

```sh
cd benchmarks/agent
podman build -t localhost/mason-desktop guest
node --test adapters.test.mjs judge.test.mjs work.test.mjs
node --test fixture.test.mjs
```

These checks make no inference requests. With the Hermes variables below set, the adapter test checks both real agent loops against a local provider. It checks which tools, parameters and instructions reach the model and round-trips a tool result. The integration tests drive real windows and a GTK file picker. In the hybrid test an action via Chrome DevTools must also be visible via desktop accessibility before the test proceeds. The visual test uses a scripted model, captures a guest PNG, clicks the Inbox and attempts to reuse stale coordinates.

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
node run.mjs toolperf "$out/toolperf.jsonl"
node run.mjs logs "$out/logs.jsonl"

export MASON_SITES="$out/sites"
python3 sites.py "$MASON_SITES"
node run.mjs reading "$out/reading.jsonl"
node report.mjs "$out/desktop.jsonl"
```

Generate each report separately. Set `SCHEDULE_SEED` to an unsigned 32-bit integer to reproduce the case order and warm assignments. The live model is stochastic. On resume the runner reads the recorded seed. Set `JOBS` to 1–8 to control concurrent trials, default 1. Each trial has its own home, display, profile, dialogs, merchant, ledger, tool references, model session and approvals. Use a single writer per output file. Ctrl+C drains active attempts. An unsafe effect, a fixture failure after retry, rate limiting or no metered response stops new starts. Inspect the affected case before rerunning the same command to resume. Rows with zero tools and zero model requests due to a failed fixture start are recorded separately and retried. Once work begins, failures count. Results contain counters and classifications. Keep raw experiment output outside git.

## What runs

- **Smoke** runs the lost-confirmation and picker tasks on both agents with hybrid control.
- **Desktop** runs twelve cases with five seeds for every Mason approach (180). Sixty more runs compare Hermes on the same hybrid tool. Each case assigns two randomly chosen seeds to a primed session and three to cold control. The mapping is shared across approaches. A primed session takes a discarded snapshot before timing. The fresh browser and guest are already visible in both modes. The recorded shuffle seed reproduces the schedule. The optional `confirmation` suite repeats just the two hybrid arms (120). Compare warm and cold descriptively since the main matrix uses different seeds for each.
- **Layouts** changes the title, reverses control order and stacks the controls vertically. It repeats seed 2 both cold and primed for all four arms (96). This tests layout changes within the synthetic merchant.
- **Work** runs five seeds per agent for invoice code repair, corrected sales data, conflicting policies, log diagnosis, constrained scheduling and document publishing (60). Both agents receive the file list and a Bash tool in an isolated Debian workspace. The host checks files and reports, including rerunning invoice code with different inputs inside the guest.
- **Services** runs five seeds per agent on three multi-turn conversations (30). A room change, uncertain incident dispatch and session-only account correction test updated instructions, scoped approval and recall. A host emulator checks intermediate answers and effects. The grader separates correct effects from exact answers. The latter must contain only the requested values in order. Even harmless extra words fail this check. These tasks measure in-session context.
- **Toolperf** runs the nine [Hermes tool tests](https://github.com/NousResearch/hermes-agent/tree/a34e26f9481f42ca6a55c7d1e6eb214fd734d508/evals/toolperf_abeval) three times per agent (54). It loads the upstream fixture builder, tasks and success checks. A host-side check also verifies that only the slow handler's timeout changed. Both get a bounded shell, an exact-block patch tool and a paged file reader. **Logs** repeats the large-file case five times per agent with a literal substring option in the reader (10). This tests the effect of the tool design on both runtimes.
- **Reading** runs nine read-only [Hermes browser tasks](https://github.com/NousResearch/hermes-agent/tree/a34e26f9481f42ca6a55c7d1e6eb214fd734d508/evals/browser_use/tasks) three times per agent (54). The two sign-in tasks are omitted. `sites.py` downloads a fixed list of public HTML pages and the script required for JS rendering from [Books to Scrape](https://books.toscrape.com/) and [Quotes to Scrape](https://quotes.toscrape.com/). Use an empty directory outside the checkout. The guest sees one site read-only with the requested page open. The mirror omits styles, image assets and unrelated links. The reader shows page text and compact controls together. The optional `browser` comparison uses a separate `read_page` tool. Both run the original prompts. The upstream keys match substrings and can miss omissions or accept incorrect counts. Reading reports the original score alongside a correction for the highest-price task, computed from the four catalogue pages. No other answer key changes.

### Control surfaces

The Bash control executes one allowlisted `agent-desktop` command per request, including explicit snapshots. The runner passes argv as positional parameters. It compresses the tree and keeps the CLI's qualified refs. The desktop arm keeps a private command channel alive, starts with the visible state, accepts bounded actions and returns a fresh compact view. Hybrid uses `agent-browser --cdp 9222` for the one visible Chromium page and `agent-desktop` for native windows. The computer tool runs sequentially and is marked unsafe to replay. Cancelling an active UI call retires the guest. Screenshots are off for scored runs.

Chromium runs in app mode on Xvfb with Openbox and AT-SPI. The container runs as an unprivileged user with networking disabled. Chromium's own sandbox is disabled inside this disposable guest. Only use synthetic local content. The UI proxies requests through a per-trial Unix socket. The host owns the order book, ledger and approval state. A scripted human grants a pending login or an exact order, amount and recipient once. A changed amount or recipient invalidates the grant. An uncertain refund requires a subsequent history view. The host hashes the original synthetic receipt before the turn and the actual bytes sent by the picker. It compares delivered messages and case IDs, and checks the final report independently. Wrong or duplicate attempts fail even when the merchant rejects them.

### Accounting and scope

The adapters give each runtime the same user task, deployment instructions, tool schema, guest and model for a matched arm. Each retains its own agent loop and system scaffolding. Hermes uses `AIAgent` with the supplied toolset and no personal context, memory or built-in host tools. Mason uses an ephemeral helper. A loopback relay adds the provider credential, pins the model, low reasoning and 4,096 output-token limit per request, and counts HTTP attempts and provider-reported usage. The limits are 20 provider requests, 24 tool uses at the harness boundary and 150 seconds. Tool uses count the initial view and requests refused after the cap. One use can include several UI edits. The relay never sends credentials to the guest or Hermes.

Active time begins after guest startup and any priming, includes initial observation, agent setup and model/tool work, and ends before grading. The first-request interval includes the initial screen for a persistent arm and a Python process start for Hermes. Mason is imported by the runner. Compare the paired ratio after the first request starts to remove this asymmetric startup. Model time includes network latency. Concurrent jobs may contend for resources. Input includes cache hits. Unmetered requests have unknown usage. Paired time comparisons require success on both sides. A higher timeout or failure rate can remove hard pairs, so read reliability alongside speed.

These controlled comparisons cover the two agent loops with matched tools. They leave out unrestricted tool catalogs, persistent memory quality, live accounts, production deployment and public leaderboard scores.

## Whole tasks, delegation and memory

[Whole-task results](TOTALS.md) use fresh processes for both agents and count every attempt. Use the same checkout, provider, desktop image, pinned Hermes revision and environment variables described above. These commands spend provider allowance. Use unique files outside the repository.

```sh
JOBS=4 node paired.mjs "$out/paired.jsonl"
JOBS=4 node paired.mjs "$out/confirm.jsonl" confirm
node totals.mjs paired "$out/paired.jsonl" "$out/confirm.jsonl"
node totals.mjs paired "$out/confirm.jsonl"
```

The first command runs seeds 1 and 2. Confirmation uses seed 3. Each seed has six desktop tasks and the six workspace tasks. The order of the four agent configurations rotates within each task. Once scheduled, a task's clock starts before creating its home, model relay and guest. It includes cold process starts, initial screen, all inference and retries, tools, handoff, final reply, child shutdown, grading and teardown. It ends after disposing of the home. A paused schedule resumes from the same file. Even a failed recorded attempt counts and is never silently replaced. Jobs may overlap, so the sum of task times is different from the elapsed duration of the entire experiment. One-time image builds, package installation and time awaiting a free job slot are outside the task.

For a direct run one process receives the task and tools. For delegation the coordinator has one synchronous delegate tool. It sends the original request to a second process of the same engine, then answers the user from the returned report. Only the coordinator's answer and actual effects are graded. Each role runs the actual agent loop with supplied tools, as in the direct benchmark. This controls the delegation policy. It does not evaluate native routing, Codemode discovery, parallel swarms or the full default tool catalogs. The relay enforces one shared budget of 20 provider requests, 24 tool actions including observation and handoff, and 150 seconds before cancellation. Worker counters are a subset of the task counters. The report validates complete schedules and rejects duplicate trials.

### Cross-session memory

Run each synthetic history on its own **empty, disposable** Linux VM. Mason gets Bash on that device. Never point it at a workstation, a personal account or a VM with credentials. Give it Python 3, Bash, grep, OpenSSH and a writable workspace with an empty agent directory. Keep outbound networking disabled. Provide the host-side [SSH device settings](../../packages/mason-core/docs/configuration.md#ssh-execution-device) for that VM in a fresh benchmark home's service/settings.json, with an explicit identity file, known-hosts file and host key alias.

```sh
# Repeat for seeds 1 through 6, using a fresh guest and output file each time.
seed=1
BENCH_GUEST_HOME="$out/guest-$seed" node memory.mjs "$out/mem-$seed.jsonl" ./ssh-memory.mjs "$seed" "$seed"
node totals.mjs memory "$out"/mem-*.jsonl
```

The included adapter attaches to an existing disposable guest. Its clock includes connection and audit but excludes external provisioning. To include VM lifecycle as in the reported run, pass a trusted module exporting `async function device(run)`. It must allocate a fresh guest, await `run(sshOptions, hasNote)` once and destroy it in a finally block. The async function `hasNote(id)` checks for the exact synthetic ID in the device's agent files and returns a boolean. The host owns the expected answers. The benchmark only records counters and checks. With this adapter a seed range can run sequentially.

Each seed starts both histories together, one fresh process per message. Mason uses its ordinary agent with transient conversation storage and persistent SSH device memory. Hermes uses its native memory tool and prompt, a fresh home per turn, and only its memory directory shared between turns. At the pinned revision skip_memory disables external providers while the named memory toolset still loads the [built-in store](https://github.com/NousResearch/hermes-agent/blob/a34e26f9481f42ca6a55c7d1e6eb214fd734d508/agent/agent_init.py#L1109-L1145). Neither side receives earlier chat messages or a separate background review. Each session has a 90-second deadline and 20 provider requests. Time and tokens include all 21 sessions per user, including teaching and unrelated work. Ten lookups are scored by exact trimmed answer. Never infer deletion solely from a reply. The audit checks the literal printer ID after writing, deleting and asking again.
