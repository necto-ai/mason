import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAgent, loadHomeConfig } from "../index.ts";
import { ensureHome, home as homePaths } from "../src/home.ts";
import { catalogPath, connectModels, ensureCatalog } from "../src/models.ts";
import { DEFAULT_SOUL } from "../src/prompt.ts";

async function withHome(run: (dir: string) => Promise<void>): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "mason-config-"));
	try {
		await ensureHome(homePaths(dir), DEFAULT_SOUL);
		await run(dir);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

async function seeded(dir: string): Promise<string[]> {
	const service = join(dir, "service");
	return Promise.all([
		readFile(join(service, "settings.json"), "utf8"),
		readFile(join(service, "data", "models.json"), "utf8"),
	]);
}

test("settings and the catalog are seeded once and left alone", async () => {
	await withHome(async (dir) => {
		const first = await createAgent({ ...(await loadHomeConfig(dir)), faux: true, storage: "memory" });
		await first.agent.close();
		const before = await seeded(dir);

		const second = await createAgent({ ...(await loadHomeConfig(dir)), faux: true, storage: "memory" });
		await second.agent.close();
		assert.deepEqual(await seeded(dir), before);
	});
});

test("deployment instructions are optional home configuration text", async () => {
	await withHome(async (home) => {
		const path = homePaths(home).settings;
		await writeFile(path, JSON.stringify({ instructions: "Use /files for shared files." }));
		assert.equal((await loadHomeConfig(home)).instructions, "Use /files for shared files.");
		await writeFile(path, JSON.stringify({ instructions: 7 }));
		await assert.rejects(loadHomeConfig(home), /settings\.json: instructions must be a string/);
		await writeFile(path, JSON.stringify({}));
		assert.equal((await loadHomeConfig(home)).instructions, undefined);
	});
});

test("obsolete tool budgets are not silently accepted", async () => {
	await withHome(async (home) => {
		await writeFile(homePaths(home).settings, JSON.stringify({ tools: { maxDeclared: 12 } }));
		await assert.rejects(loadHomeConfig(home), /settings\.json: unknown setting "tools"/);
	});
});

test("the catalog is read, never rewritten", async () => {
	await withHome(async (dir) => {
		const catalog = {
			providers: {
				first: { api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", models: [{ id: "a" }] },
				second: { api: "anthropic-messages", baseUrl: "http://127.0.0.1:2", models: [{ id: "b" }] },
			},
		};
		const path = catalogPath(homePaths(dir));
		await writeFile(path, JSON.stringify(catalog, null, "\t"));
		await ensureCatalog(homePaths(dir));
		const { ref } = await connectModels({ provider: "second", model: "b", thinking: "off" }, homePaths(dir));
		assert.deepEqual(ref, { provider: "second", modelId: "b" });
		assert.deepEqual(JSON.parse(await readFile(path, "utf8")), catalog);
	});
});

test("a model the catalog does not have is refused, naming both files", async () => {
	await withHome(async (dir) => {
		await ensureCatalog(homePaths(dir));
		await assert.rejects(
			connectModels({ provider: "ollama", model: "nope", thinking: "off" }, homePaths(dir)),
			/settings\.json: "ollama\/nope" is not a model mason can run; ollama has bonsai-2:9b, bonsai-2:27b/,
		);
	});
});

test("a thinking level the model does not support is refused", async () => {
	await withHome(async (dir) => {
		await writeFile(
			catalogPath(homePaths(dir)),
			JSON.stringify({
				providers: {
					plain: { api: "openai-completions", baseUrl: "http://127.0.0.1:1/v1", models: [{ id: "chat" }] },
				},
			}),
		);
		await assert.rejects(
			connectModels({ provider: "plain", model: "chat", thinking: "high" }, homePaths(dir)),
			/thinking "high" is not supported by "plain\/chat"; use /,
		);
	});
});

test("a key in the catalog resolves an environment variable and a command, through pi", async () => {
	await withHome(async (dir) => {
		process.env.MASON_TEST_KEY = "sk-from-env";
		const catalog = (key: string) => ({
			providers: {
				edge: {
					api: "openai-completions",
					baseUrl: "http://127.0.0.1:1/v1",
					apiKey: key,
					models: [{ id: "chat" }],
				},
			},
		});
		try {
			await writeFile(catalogPath(homePaths(dir)), JSON.stringify(catalog("$MASON_TEST_KEY")));
			const fromEnv = await connectModels({ provider: "edge", model: "chat", thinking: "off" }, homePaths(dir));
			assert.equal((await fromEnv.models.getAuth("edge"))?.auth.apiKey, "sk-from-env");

			await writeFile(catalogPath(homePaths(dir)), JSON.stringify(catalog("!echo sk-from-cmd")));
			const fromCommand = await connectModels({ provider: "edge", model: "chat", thinking: "off" }, homePaths(dir));
			assert.equal((await fromCommand.models.getAuth("edge"))?.auth.apiKey, "sk-from-cmd");
		} finally {
			process.env.MASON_TEST_KEY = undefined;
		}
	});
});

test("two homes keep their own files", async () => {
	await withHome(async (one) => {
		await withHome(async (two) => {
			await loadHomeConfig(one);
			await loadHomeConfig(two);
			await writeFile(join(one, "service", "settings.json"), JSON.stringify({ provider: "one", model: "one" }));
			assert.equal(JSON.parse(await readFile(join(two, "service", "settings.json"), "utf8")).provider, "ollama");
		});
	});
});

test("an ssh device is optional, and its own block is validated by name", async () => {
	await withHome(async (home) => {
		const path = homePaths(home).settings;
		const ssh = {
			host: "mason-worker",
			port: 2222,
			user: "mason",
			identityFile: "/keys/client",
			knownHostsFile: "/keys/known_hosts",
			hostKeyAlias: "mason-worker",
			workspaceDir: "/workspace",
		};
		await writeFile(path, JSON.stringify({ ssh }));
		assert.deepEqual((await loadHomeConfig(home)).ssh, ssh);
		for (const override of [{ configFile: "/keys/config" }, { ssh: "/keys/custom-ssh" }]) {
			await assert.rejects(async () => {
				const opened = await createAgent({ home, ssh: { ...ssh, ...override }, faux: true, storage: "memory" });
				await opened.agent.close();
			}, /do not accept ssh\.configFile or a custom ssh program/);
		}
		const spaced = { ...ssh, identityFile: "/keys/with space/client" };
		await writeFile(path, JSON.stringify({ ssh: spaced }));
		assert.deepEqual((await loadHomeConfig(home)).ssh, spaced);
		await writeFile(path, JSON.stringify({}));
		assert.equal((await loadHomeConfig(home)).ssh, undefined);

		for (const [block, message] of [
			[{ ...ssh, port: 0 }, /settings\.json: ssh\.port must be an integer from 1 to 65535/],
			[{ ...ssh, port: 22.5 }, /settings\.json: ssh\.port must be an integer from 1 to 65535/],
			[{ ...ssh, host: "" }, /settings\.json: ssh\.host must be a non-empty string/],
			[{ ...ssh, host: "-oProxyCommand=x" }, /settings\.json: ssh\.host must not start with "-"/],
			[{ ...ssh, host: "mason worker" }, /settings\.json: ssh\.host must not contain spaces or control characters/],
			[
				{ ...ssh, hostKeyAlias: "mason\nworker" },
				/settings\.json: ssh\.hostKeyAlias must not contain spaces or control characters/,
			],
			[{ ...ssh, user: "mason " }, /settings\.json: ssh\.user must not contain spaces or control characters/],
			[{ ...ssh, user: 7 }, /settings\.json: ssh\.user must be a non-empty string/],
			[{ ...ssh, identityFile: "keys/client" }, /settings\.json: ssh\.identityFile must be an absolute path/],
			[{ ...ssh, configFile: "/keys/config" }, /settings\.json: ssh: unknown setting "configFile"/],
			[{ ...ssh, knownHostsFile: "known_hosts" }, /settings\.json: ssh\.knownHostsFile must be an absolute path/],
			[{ ...ssh, workspaceDir: "workspace" }, /settings\.json: ssh\.workspaceDir must be an absolute path/],
			[
				{ ...ssh, workspaceDir: "/work space/\u0001" },
				/settings\.json: ssh\.workspaceDir must not contain control characters or a double quote/,
			],
			[
				{ ...ssh, identityFile: '/keys/a"b' },
				/settings\.json: ssh\.identityFile must not contain control characters or a double quote/,
			],
			[{ host: ssh.host }, /settings\.json: ssh\.hostKeyAlias must be a non-empty string/],
			[{ ...ssh, loginShell: true }, /settings\.json: ssh: unknown setting "loginShell"/],
		] as const) {
			await writeFile(path, JSON.stringify({ ssh: block }));
			await assert.rejects(loadHomeConfig(home), message);
		}
	});
});
