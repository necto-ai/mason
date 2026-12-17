# Proof service

A separate, Mason-based service for the Codesmith Proof shape: for each pull request it reads what the PR claims,
writes those behavioural claims to durable state, exercises them before and after the change in a fresh Linux
sandbox, and posts one report comment plus one GitHub check per commit. It is not code review: no inline comments,
linters, SAST or code graph.

The service consumes Mason's public embedding (`createAgent` and the durable per-PR agent home) from
`packages/mason-core/index.ts`; it does not add features to `mason-core`. Deployment files, model credentials,
GitHub App keys and per-repository secrets stay outside source repositories.

## Run and check

From a checkout with `packages/mason-core` dependencies installed:

```sh
npm test --prefix services/proof
npm run typecheck --prefix services/proof
bash services/proof/test/podman-boundary.sh   # or: npm run boundary --prefix services/proof
```

The unit/integration suite is offline: a faux Mason model, fixture GitHub events, a fake GitHub API and a fake
sandbox. It covers one run per PR, duplicate webhook/comment idempotency, same-head suppression, explicit runs,
claim states and check verdicts, verification dropping ungrounded findings, report formatting and secret masking,
push carry-forward/recheck/retire/new claims, skip rules, pending-head collapse, 10/60-minute limits, missing
secrets/config blocking and retry, dismissal/restore, expired-lease recovery and stale-worker fencing.

`podman-boundary.mts` is the real-sandbox boundary check. It needs rootless Podman, OpenSSH, `ssh-keygen` and
network access only if the test image is not cached (`localhost/proof-boundary:ubuntu-24.04`). It boots a fresh
container with no bind mounts, copies a tiny git repository in, runs a scenario at base and head over SSH, and
checks that the guest cannot read a host state file, cannot see the host GitHub token or fixture key, and has no
egress path to a host loopback service. It also proves artifacts transfer back to host storage, secret values are
masked in the report, the container is removed, and host state is untouched.

## Shape

| Module | Responsibility |
| --- | --- |
| `src/engine.ts` | `ProofService`: webhook/comment/reaction handling, queue, leases, claim loop, verification, verdict, idempotent outbox publishing, dismissal/restore, timers and recovery. |
| `src/store.ts` | `node:sqlite` durable state: PR records, runs, triggers, claims, findings, dismissals, skips, artifacts and outbox. All transitions are transactional. |
| `src/planner.ts` | `MasonPlanner`: one durable Mason agent home per PR, reopened across pushes. The model writes exactly one main claim and optional supporting claims as JSON. |
| `src/sandbox.ts` interfaces (`src/ssh-sandbox.ts`, `src/podman-sandbox.ts`) | `SandboxFactory` seam; `SshSandboxFactory` runs scenario commands at base/head over SSH and transfers declared artifacts back; `podmanSandboxProvisioner` starts/disposes one fresh rootless container per run. |
| `src/github.ts` | Webhook signature verification and event parsing, `FakeGitHub` for tests, `HttpGitHub` for the GitHub REST API (PR data, AGENTS.md instructions, optional `.proof/rules.json`, permissions, comments and checks). |
| `src/verdict.ts` | Pure verdict rules: `Passed` only with the main claim matched on the head (or explicitly carried forward), no difference, no issue, no blocked/not-run claim, no active dismissal; `Failed` on differences/issues; `Neutral` on blocked, stopped, timed out, undismissed-pending or early end; `Skipped` when no run applies. Paused leftovers do not block a pass. |
| `src/report.ts` | One report: main claim and observed before/after evidence, inference separate from observation, supporting tally (problems first), callouts, notes and a footer naming the commit and stubbed/not-run services. |
| `src/artifacts.ts` | Host artifact storage and HMAC access-controlled URLs; artifact text is masked before storage. |
| `src/secrets.ts` | Deployment-level config loading, required-name resolution, fork exclusion, forbidden host credential names and report/artifact masking. |
| `src/server.ts` | HTTP surface: `POST /webhooks/github`, `GET /artifacts/:id?token=…`, `GET /healthz`, plus a worker tick loop. |

## State flow

```text
webhook / comment -> enqueue (dedup by trigger id)
  same head queued/running/published:
    automatic -> ignored
    explicit  -> edits/keeps the same run/comment/check
  active run + newer push:
    queued -> superseded
    running -> PR.pendingSha set; newest push wins; active finishes in-flight for its own SHA
  -> queued run -> worker lease -> plan -> claims Pending
  -> before/after sandbox observations -> claim states committed as they finish
  -> verification pass (evidence/commit check, ungrounded findings dropped)
  -> report/check outbox (idempotent comment marker + check external id) -> published
```

- A push after a passed run carries an unchanged `Matches` claim forward only when its `scenario.affects` paths are
  untouched; affected/new claims are rechecked and claims omitted by the new plan are retired. Dismissals live in
  durable state keyed to the PR and survive pushes; restoring removes the dismissal and recomputes the published
  report/check.
- The 10-minute cutoff stops starting claims and marks remaining ones `Paused`; in-flight work finishes. The
  60-minute hard cap aborts in-flight work, marks the rest `Not run`, publishes partial evidence and ends `Neutral`,
  never `Passed`.
- An expired worker lease requeues one retry and fences the stale worker with a generation number. Completed claim
  records are kept and only pending claims run again. A second expiry or repeated environment failure publishes a
  neutral check with a stated reason.
- Once the main claim is observed, an in-progress report fills in after each finished claim on the same comment/check;
  nothing is posted before that unless the run ends.
- Side effects go through an outbox with deterministic keys. Comment publishing looks up the marker before creating,
  and check runs use one `external_id` per repo/PR/SHA, so retries and restarts edit in place rather than duplicate.

## Deployment

Keep runtime configuration outside Git (mode `0600` for secrets). Per repository, configure the secrets/config the
evidence plans declare, optional `rules` (`alwaysRun`, `skip`, `scenarioHints`), and whether a repository rules file
`.proof/rules.json` is used. A claim declares `requires: ["secret:NAME", "config:NAME"]`; missing names make the
claim `Blocked` and are reported without values. Saving a value does not enqueue a run; the next trigger retries
blocked claims and keeps matched ones. Forks never receive repository secrets.

A deployment entrypoint wires the public exports roughly like this:

```ts
import {
  HttpGitHub, MasonPlanner, podmanSandboxProvisioner, ProofService, ProofStore, SshSandboxFactory, startProofServer,
} from "mason-proof"; // or relative imports in this repo

const store = ProofStore.open("/var/lib/proof/proof.sqlite");
const github = new HttpGitHub({ token: process.env.GITHUB_TOKEN! });
const planner = new MasonPlanner({ homeRoot: "/var/lib/proof/agents", model: { provider: "anthropic", model: "..." } });
const sandbox = new SshSandboxFactory({
  provision: podmanSandboxProvisioner({
    image: "registry.example/proof-sandbox:ubuntu-24.04",
    sourceDir: "/var/lib/proof/source",
    setupCommand: "npm ci --offline", // trusted image/setup; PR code runs only inside the sandbox
  }),
});
const service = new ProofService({ store, config, github, planner, sandbox });
await startProofServer({
  service, store, artifactKey: config.artifactSigningKey,
  webhookSecret: process.env.PROOF_WEBHOOK_SECRET,
  host: "127.0.0.1", port: 8080,
});
```

The sandbox image is deployment-owned. It needs `sshd`, `git` and whatever scenarios need (for UI: Chromium,
Playwright and ffmpeg; for library/CLI: Node and the repository toolchain). Scenarios are shell `command` strings
run in the checked-out repo at the base and head commits, with declared `artifacts` (`screenshot`, `video`, `text`,
`command`) copied back to host storage. The planner prompt asks for an executable `command` and expectation matchers;
a scenario with no observation expectation cannot pass verification.

A Firecracker/KVM provisioner can implement the same `SshSandboxHandle` shape (`ssh`, absolute `repoDir`, optional
`baseEnv`, `dispose`) without changing the engine; the included provisioner is rootless Podman. No host directory is
bind-mounted: keys and source are copied into the container, and the container is removed on dispose.

### GitHub App

The service expects a GitHub App webhook secret and installation token with read access to pull requests/contents
and write access to issue comments and checks. Events: `pull_request` (`opened`, `reopened`, `ready_for_review`,
`synchronize`), `issue_comment` (PR comments only) and `reaction`. An explicit request is a PR comment containing
`@proof prove it` (optional notes after it) from someone with `write`, `maintain` or `admin` permission. Dismissal is
`@proof dismiss report [reason]`, `@proof dismiss claim <id> [reason]`, and restore is `@proof restore report` or
`@proof restore claim <id>`, or `-1`/`+1` reactions on the report comment from a write-access user. There are no
inline review comments.

### Artifacts and credentials

The host stores artifact bytes/text and serves them at signed, access-controlled URLs
(`/artifacts/:id?token=…`). Report and artifact text are masked with every configured secret value before rendering
or storage. The sandbox receives only the copied source and the declared test environment; host GitHub credentials
and durable state never enter it. `GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_APP_PRIVATE_KEY` and `PROOF_GITHUB_TOKEN` are
refused even if named as requirements.

## Not verified live

The offline suite and the Podman boundary check pass locally. The live pilot needs human gates that are not
available to an agent: creating/installing a GitHub App as an org owner (2FA/sudo), an HTTPS artifact host, and
real model credentials. Those were not claimed as passed. A Firecracker-specific provisioner and a live UI/library
pilot on real PRs remain deployment work on top of the same interfaces.
