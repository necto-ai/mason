import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { FauxStep } from "../index.ts";

export type ChatRequest = {
	messages: { role: string; content?: string; tool_calls?: unknown[] }[];
	tools?: { function: { name: string; parameters: object } }[];
};

export async function chatFixture(
	t: Pick<TestContext, "after">,
	home: string,
	serve: (body: ChatRequest, res: ServerResponse) => void,
) {
	const server = createServer(async (req, res) => {
		let raw = "";
		for await (const chunk of req.setEncoding("utf8")) raw += chunk;
		serve(JSON.parse(raw), res);
	});
	await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
	t.after(() => {
		server.closeAllConnections();
		server.close();
	});
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	await mkdir(join(home, "service", "data"), { recursive: true });
	await writeFile(
		join(home, "service", "data", "models.json"),
		JSON.stringify({
			providers: {
				ollama: {
					api: "openai-completions",
					baseUrl: `http://127.0.0.1:${addr.port}/v1`,
					apiKey: "fixture-token",
					models: [{ id: "bonsai-2:9b", contextWindow: 128_000 }],
				},
			},
		}),
	);
}

export const systemPrompt = ({ messages }: ChatRequest) =>
	messages
		.filter((m) => m.role === "system" || m.role === "developer")
		.map((m) => m.content)
		.join("\n");

export function reply(res: ServerResponse, step: FauxStep, input = 10) {
	res.writeHead(200, { "content-type": "text/event-stream" });
	const send = (choices: unknown[], usage?: object) =>
		res.write(`data: ${JSON.stringify({ id: "test", choices, usage })}\n\n`);
	const delta =
		typeof step === "string"
			? { role: "assistant", content: step }
			: {
					tool_calls: [
						{
							index: 0,
							id: `tool-${crypto.randomUUID()}`,
							type: "function",
							function: { name: step.call, arguments: JSON.stringify(step.arguments) },
						},
					],
				};
	send([{ index: 0, delta, finish_reason: null }]);
	send([{ index: 0, delta: {}, finish_reason: typeof step === "string" ? "stop" : "tool_calls" }]);
	send([], { prompt_tokens: input, completion_tokens: 2, total_tokens: input + 2 });
	res.end("data: [DONE]\n\n");
}
