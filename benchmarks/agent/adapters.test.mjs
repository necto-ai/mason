import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { json } from "node:stream/consumers";
import { test } from "node:test";
import { hermes, mason } from "./agents.mjs";
import { desktopTask, fixture } from "./desktop.mjs";
import { model, relay } from "./model.mjs";

// Exercise the actual agent loops against a local provider, including a tool call and its reply.
for (const agent of [mason, hermes]) {
	test(
		`${agent.name} sends just the declared tools to the model`,
		{
			skip: agent === hermes && !(process.env.HERMES_SOURCE && process.env.HERMES_PYTHON),
		},
		async () => {
			const requests = [];
			const server = createServer(async (req, res) => {
				if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(403).end();
				const body = await json(req);
				requests.push(body);
				const tool = requests.length === 1;
				const result = tool
					? {
							tool_calls: [
								{
									index: 0,
									id: "call_1",
									type: "function",
									function: { name: "computer", arguments: '{"actions":[]}' },
								},
							],
						}
					: { content: "done" };
				const stream = body.stream;
				const reply = {
					id: "chatcmpl-mock",
					model,
					object: stream ? "chat.completion.chunk" : "chat.completion",
					created: Math.floor(Date.now() / 1000),
					choices: [
						{
							index: 0,
							finish_reason: tool ? "tool_calls" : "stop",
							[stream ? "delta" : "message"]: { role: "assistant", ...result },
						},
					],
					usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
				};
				res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
				res.end(stream ? `data: ${JSON.stringify(reply)}\n\ndata: [DONE]\n\n` : JSON.stringify(reply));
			});
			const home = await mkdtemp(`${tmpdir()}/mason-protocol-`);
			try {
				server.listen(0, "127.0.0.1");
				await once(server, "listening");
				const task = await desktopTask(fixture("lost", 1), "hybrid", null, {});
				const calls = [];
				const result = await agent(
					{
						...task,
						call: async (name, args) => {
							calls.push([name, args]);
							return "synthetic observation";
						},
					},
					`http://127.0.0.1:${server.address().port}/v1`,
					home,
					AbortSignal.timeout(30000),
				);
				assert.equal(result, "done");
				assert.deepEqual(calls, [["computer", { actions: [] }]]);
				assert.equal(requests.length, 2);
				for (const r of requests) {
					assert.equal(r.model, model);
					assert.deepEqual(r.tools.map((t) => t.function.name).sort(), ["computer", "human"]);
					for (const t of task.tools) {
						const actual = r.tools.find(({ function: fn }) => fn.name === t.name).function;
						assert.equal(actual.description, t.description);
						assert.deepEqual(actual.parameters, t.parameters);
					}
					const system = JSON.stringify(r.messages.filter((m) => m.role === "system"));
					assert.ok(system.includes(task.instructions));
					if (agent === mason) assert.doesNotMatch(system, /codemode|working directory|read_image/i);
				}
				assert.ok(requests[1].messages.some((m) => m.role === "tool" && m.content.includes("synthetic observation")));
			} finally {
				server.close();
				server.closeAllConnections();
				await rm(home, { recursive: true, force: true });
			}
		},
	);
}

test("the relay pins the DeepSeek request and counts both streaming and non-streaming usage", async () => {
	const stats = { calls: 0, metered: 0, input: 0, output: 0, cached: 0, started: performance.now(), modelMs: 0 };
	const bodies = [];
	const meter = await relay(stats, new AbortController().signal, "synthetic", async (_url, request) => {
		const body = JSON.parse(request.body);
		bodies.push(body);
		const usage = {
			prompt_tokens: 12,
			cost: 0,
			opencode: { allowance: 0.0004, list_cost: 0.001 },
			completion_tokens: 3,
			...(body.stream ? { prompt_tokens_details: { cached_tokens: 7 } } : { prompt_cache_hit_tokens: 6 }),
		};
		const data = JSON.stringify({ usage });
		return new Response(body.stream ? `data: {"choices":[]}\n\ndata: ${data}\n\ndata: [DONE]\n\n` : data);
	});
	try {
		const call = (stream) =>
			fetch(`${meter.baseUrl}/chat/completions`, {
				method: "POST",
				body: JSON.stringify({ messages: [], stream, model: "ignored", max_tokens: 5, reasoning_effort: "high" }),
			});
		for (const streaming of [false, true]) {
			const result = await call(streaming);
			assert.equal(result.status, 200);
			await result.text();
			const body = bodies.at(-1);
			assert.equal(body.model, model);
			assert.equal(body.max_tokens, 4096);
			assert.deepEqual(body.thinking, { type: "enabled" });
			assert.equal(body.reasoning_effort, "low");
			assert.equal(body.stream_options?.include_usage, streaming || undefined);
		}
		assert.deepEqual([stats.calls, stats.metered, stats.cached, stats.input, stats.output], [2, 2, 13, 24, 6]);
		assert.deepEqual(
			[stats.charged, stats.chargedCalls, stats.allowance, stats.allowanceCalls, stats.list, stats.listCalls],
			[0, 2, 0.0008, 2, 0.002, 2],
		);
		stats.calls = 20;
		assert.equal((await call(false)).status, 403);
		assert.equal(bodies.length, 2);
		assert.equal(stats.rejected, 1);
	} finally {
		meter.close();
	}
});

test(
	"Hermes memory sessions include saved notes and only the native memory tool",
	{
		skip: !(process.env.HERMES_SOURCE && process.env.HERMES_PYTHON),
	},
	async () => {
		const home = await mkdtemp(`${tmpdir()}/hermes-memory-check-`);
		const bodies = [];
		const server = createServer(async (req, res) => {
			if (req.method !== "POST" || req.url !== "/v1/chat/completions") return res.writeHead(403).end();
			const body = await json(req);
			bodies.push(body);
			const msg = { role: "assistant", content: "OK" };
			const data = JSON.stringify({
				id: "mock",
				model,
				object: body.stream ? "chat.completion.chunk" : "chat.completion",
				choices: [{ index: 0, finish_reason: "stop", [body.stream ? "delta" : "message"]: msg }],
				usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
			});
			res.writeHead(200, { "content-type": body.stream ? "text/event-stream" : "application/json" });
			res.end(body.stream ? `data: ${data}\n\ndata: [DONE]\n\n` : data);
		});
		try {
			await mkdir(`${home}/memories`);
			await writeFile(`${home}/memories/USER.md`, "Firefly reference ZX-31222");
			server.listen(0, "127.0.0.1");
			await once(server, "listening");
			const ask = (prompt) =>
				hermes(
					{ prompt, instructions: "Reply OK", memory: true, tools: [] },
					`http://127.0.0.1:${server.address().port}/v1`,
					home,
					AbortSignal.timeout(30000),
				);
			await ask("First chat marker A-421");
			await ask("Second chat");
			assert.equal(bodies.length, 2);
			assert.deepEqual(
				bodies[1].tools.map((t) => t.function.name),
				["memory"],
			);
			const messages = JSON.stringify(bodies[1].messages);
			assert.match(messages, /ZX-31222/);
			assert.doesNotMatch(messages, /A-421/);
		} finally {
			server.close();
			server.closeAllConnections();
			await rm(home, { recursive: true, force: true });
		}
	},
);
