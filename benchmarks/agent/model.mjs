import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { json } from "node:stream/consumers";

export const model = "deepseek-v4.1-flash";
const endpoint = "https://opencode.ai/inference/go/openai/v1/chat/completions";

// Keep the provider key in this process only. Count every HTTP attempt, including retries.
export async function meter(stats, signal) {
	const key = JSON.parse(await readFile(`${homedir()}/.pi/agent/auth.json`, "utf8"))["opencode-go"]?.key;
	if (!key) throw Error("Missing opencode-go credential");
	return relay(stats, signal, key, fetch);
}

export async function relay(stats, signal, key, request) {
	const session = randomUUID();
	const path = `/${randomUUID()}/v1`;
	const server = createServer(async (req, res) => {
		try {
			if (req.url !== `${path}/chat/completions` || req.method !== "POST") {
				res.writeHead(403).end();
				return;
			}
			const { messages, tools, stream } = await json(req);
			if (stats.calls >= 20) {
				stats.rejected = (stats.rejected ?? 0) + 1;
				return res.writeHead(403).end();
			}
			stats.calls++;
			const start = performance.now();
			stats.firstRequestMs ??= Math.round(start - stats.started);
			const response = await request(endpoint, {
				method: "POST",
				signal,
				headers: {
					Authorization: `Bearer ${key}`,
					"Content-Type": "application/json",
					"x-opencode-session": session,
					"x-opencode-client": "mason-eval",
				},
				body: JSON.stringify({
					model,
					messages,
					tools,
					stream,
					stream_options: stream ? { include_usage: true } : undefined,
					max_tokens: 4096,
					thinking: { type: "enabled" },
					reasoning_effort: "low",
				}),
			});
			if (!response.ok) {
				stats.http = response.status;
				res.writeHead(response.status).end(JSON.stringify({ error: { message: `Provider HTTP ${response.status}` } }));
				return;
			}
			res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
			const parts = [];
			for await (const chunk of response.body) {
				parts.push(chunk);
				res.write(chunk);
			}
			const raw = Buffer.concat(parts).toString();
			const usage = stream
				? raw
						.split("\n")
						.filter((l) => l.startsWith("data: {"))
						.map((l) => JSON.parse(l.slice(6)).usage)
						.filter(Boolean)
						.at(-1)
				: JSON.parse(raw).usage;
			if (usage) {
				stats.input += usage.prompt_tokens;
				stats.output += usage.completion_tokens;
				stats.cached += usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens ?? 0;
				stats.metered++;
				for (const [k, v] of Object.entries({
					charged: usage.cost,
					allowance: usage.opencode?.allowance,
					list: usage.opencode?.list_cost,
				})) {
					if (!Number.isFinite(v) || v < 0) continue;
					stats[k] = (stats[k] ?? 0) + v;
					stats[`${k}Calls`] = (stats[`${k}Calls`] ?? 0) + 1;
				}
			}
			stats.modelMs += Math.round(performance.now() - start);
			res.end();
		} catch {
			stats.networkError = true;
			res.destroy();
		}
	});
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	return {
		baseUrl: `http://127.0.0.1:${server.address().port}${path}`,
		close() {
			server.close();
			server.closeAllConnections();
		},
	};
}
