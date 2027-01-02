import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { json } from "node:stream/consumers";
import { test } from "node:test";
import { hermes, mason } from "./agents.mjs";
import { desktopTask, fixture } from "./desktop.mjs";
import { model } from "./model.mjs";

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
