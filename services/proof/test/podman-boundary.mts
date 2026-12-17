import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ClaimDraft,
	FakeGitHub,
	MasonPlanner,
	ProofService,
	ProofStore,
	type PullRequestData,
	podmanSandboxProvisioner,
	readArtifact,
	SshSandboxFactory,
} from "../index.ts";

const IMAGE = "localhost/proof-boundary:ubuntu-24.04";
const REPO = "necto-ai/demo";
const root = await mkdtemp(join(tmpdir(), "proof-boundary-test-"));
const hostSecret = join(root, "host-secret.txt");
const hostSecretValue = "HOST_STATE_MUST_STAY_ON_HOST";
await writeFile(hostSecret, hostSecretValue);
const requests: string[] = [];
const server = createServer((request, response) => {
	requests.push(`${request.method} ${request.url}`);
	response.writeHead(200, { "content-type": "text/plain" });
	response.end("HOST_LOOPBACK_SECRET_VALUE");
});
const port = await new Promise<number>((resolve) => {
	server.listen(0, "127.0.0.1", () => {
		const address = server.address();
		assert.ok(address && typeof address !== "string");
		resolve(address.port);
	});
});
const hostGithubToken = "host-github-token-boundary-should-not-leak";
process.env.GITHUB_TOKEN = hostGithubToken;
const hostTokenBefore = process.env.GITHUB_TOKEN;

const repoDir = join(root, "repo");
await mkdir(repoDir);
const probe = `import os, socket, struct, sys
host_file, port = sys.argv[1], int(sys.argv[2])
try:
    leaked = open(host_file, "rb").read()
    print("HOST_LEAK=" + leaked.decode("utf-8", "replace"))
except Exception:
    print("HOST_LEAK=unreadable")
print("CLIENT_KEY=" + ("present" if os.path.exists("/fixture/client") else "absent"))
print("VALUE=" + open("value.txt").read().strip())
for key in sorted(k for k in os.environ if k.endswith("TOKEN") or "SECRET" in k or k in ("ALLOWED_ENV", "PATH", "HOME")):
    print("ENV=" + key + "=" + os.environ[key])
targets = [("127.0.0.1", port), ("10.0.2.2", port), ("192.168.127.2", port)]
for line in open("/proc/net/route").read().splitlines()[1:]:
    parts = line.split()
    if parts[1] == "00000000":
        targets.append((socket.inet_ntoa(struct.pack("<I", int(parts[2], 16))), port))
try:
    targets.append((socket.gethostbyname("host.containers.internal"), port))
except Exception:
    pass
reached = False
for host, port2 in targets:
    try:
        with socket.create_connection((host, port2), 0.4) as sock:
            sock.sendall(b"GET / HTTP/1.0\\r\\nHost: x\\r\\n\\r\\n")
            if sock.recv(16):
                reached = True
    except Exception:
        pass
print("LOOPBACK=" + ("reached" if reached else "blocked"))
open("result.txt", "w").write("RESULT=" + open("value.txt").read())
`;
await writeFile(join(repoDir, "probe.py"), probe);
await writeFile(join(repoDir, "value.txt"), "old\n");
const git = (args: string[]) => execFileSync("git", args, { cwd: repoDir, stdio: "pipe" });
git(["init", "-q"]);
git(["config", "user.email", "proof@example.test"]);
git(["config", "user.name", "Proof Test"]);
git(["add", "."]);
git(["commit", "-q", "-m", "base"]);
const baseSha = git(["rev-parse", "HEAD"]).toString().trim();
await writeFile(join(repoDir, "value.txt"), "new\n");
git(["add", "."]);
git(["commit", "-q", "-m", "change value"]);
const headSha = git(["rev-parse", "HEAD"]).toString().trim();

try {
	try {
		execFileSync("podman", ["image", "exists", IMAGE], { stdio: "ignore" });
	} catch {
		execFileSync(
			"podman",
			[
				"build",
				"-q",
				"-t",
				IMAGE,
				"-f",
				join(import.meta.dirname, "podman-boundary.Containerfile"),
				import.meta.dirname,
			],
			{ stdio: "inherit", timeout: 180_000 },
		);
	}
	const command = `python3 probe.py '${hostSecret}' ${port}`;
	const claims: ClaimDraft[] = [
		{
			id: "main",
			role: "main",
			text: "The value changes from old to new in an isolated sandbox",
			evidence: "library",
			plan: "Run probe.py at the base and head commits",
			requires: ["config:ALLOWED_ENV", "secret:TEST_SECRET"],
			scenario: {
				description: "Run probe.py in a fresh podman sandbox",
				affects: ["value.txt"],
				command,
				artifacts: [{ path: "result.txt", kind: "text" }],
				expectsBefore: { contains: "VALUE=old" },
				expectsAfter: { contains: "VALUE=new" },
			},
		},
	];
	const homeRoot = join(root, "planner-home");
	const planner = new MasonPlanner({ homeRoot, faux: [JSON.stringify({ claims })] });
	const github = new FakeGitHub();
	const pr: PullRequestData = {
		repo: REPO,
		number: 9,
		title: "Boundary proof",
		body: "Change value",
		diff: "value.txt old -> new",
		baseSha,
		headSha,
		headRef: "feat/value",
		isFork: false,
		commits: [{ sha: headSha, message: "change value" }],
		files: [{ path: "value.txt" }],
	};
	github.setPullRequest(pr);
	const store = ProofStore.memory();
	const provisionInputs: string[] = [];
	const provision = podmanSandboxProvisioner({
		image: IMAGE,
		sourceDir: repoDir,
		setupCommand: `test -e ${JSON.stringify(hostSecret)} && exit 1 || true`,
	});
	const sandbox = new SshSandboxFactory({
		provision: async (input) => {
			provisionInputs.push(input.runId);
			return provision(input);
		},
	});
	const service = new ProofService({
		store,
		config: {
			botName: "proof",
			repositories: {
				[REPO]: {
					config: { ALLOWED_ENV: "allowed-test-value" },
					secrets: { TEST_SECRET: "sandbox-secret-value" },
				},
			},
			artifactBaseUrl: "https://proof.example",
			artifactSigningKey: "podman-boundary-signing-key",
		},
		github,
		planner,
		sandbox,
	});
	const outcome = await service.handleEvent({
		kind: "pull_request",
		action: "opened",
		triggerId: "podman-boundary-open",
		pr,
	});
	assert.equal(outcome.accepted, true);
	const run = await service.runNext("boundary-worker");
	assert.equal(run?.verdict, "Passed", run?.reportBody);
	const report = run!.reportBody!;
	assert.match(report, /HOST_LEAK=unreadable/);
	assert.match(report, /CLIENT_KEY=absent/);
	assert.match(report, /LOOPBACK=blocked/);
	assert.match(report, /ENV=ALLOWED_ENV=allowed-test-value/);
	assert.match(report, /ENV=TEST_SECRET=\[masked\]/);
	assert.equal(report.includes(hostSecretValue), false);
	assert.equal(report.includes("HOST_LOOPBACK_SECRET_VALUE"), false);
	assert.equal(report.includes(hostGithubToken), false);
	assert.equal(report.includes("sandbox-secret-value"), false);
	assert.equal(requests.length, 0, "guest found no egress path to the host loopback service");
	assert.ok(existsSync(hostSecret), "host state file is untouched");
	const storedClaims = store.listClaims(run!.runId);
	const main = storedClaims.find((claim) => claim.id === "main")!;
	assert.equal(main.state, "Matches");
	const resultArtifact = main.after!.artifacts.find((artifact) => artifact.name === "result.txt")!;
	assert.ok(resultArtifact);
	const url = new URL(resultArtifact.url!);
	const artifact = readArtifact(
		store,
		"podman-boundary-signing-key",
		REPO,
		9,
		resultArtifact.id,
		url.searchParams.get("token")!,
	);
	assert.match(artifact?.text ?? "", /RESULT=new/);
	const leftovers = execFileSync("podman", ["ps", "-a", "--filter", "label=proof.sandbox=1", "--format", "{{.Names}}"])
		.toString()
		.trim();
	assert.equal(leftovers.includes("proof-sandbox-"), false, "sandbox container is disposed");
	store.close();
	await readFile(hostSecret, "utf8");
	assert.equal(provisionInputs.length, 1);
	console.log(
		"Podman sandbox boundary passed: isolated source, no host file/secret/loopback reach, artifacts transferred, container disposed",
	);
} finally {
	if (hostTokenBefore === undefined) delete process.env.GITHUB_TOKEN;
	else process.env.GITHUB_TOKEN = hostTokenBefore;
	server.closeAllConnections();
	server.close();
	await rm(root, { recursive: true, force: true });
}
