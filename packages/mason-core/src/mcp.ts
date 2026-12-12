import {
	isJsonRpcRequest,
	type JsonRpcRequest,
	type JsonRpcResponse,
	LATEST_PROTOCOL_VERSION,
	type McpTransport,
} from "@earendil-works/pi-mcp";
import type { McpTools } from "./tools.ts";

/** Serve only Mason's management tools on a trusted, caller-owned transport. No listener or credentials by default. */
export async function serveMason(tools: McpTools, transport: McpTransport) {
	const closed = new AbortController();
	let initialized = false;
	async function reply({ id, method, params }: JsonRpcRequest): Promise<JsonRpcResponse> {
		const base = { jsonrpc: "2.0" as const, id };
		const error = (code: number, message: string) => ({ ...base, error: { code, message } });
		if (method === "ping") return { ...base, result: {} };
		if (method === "initialize" && !initialized) {
			initialized = true;
			return {
				...base,
				result: {
					protocolVersion: LATEST_PROTOCOL_VERSION,
					serverInfo: { name: "mason", version: "1" },
					capabilities: { tools: {} },
				},
			};
		}
		if (!initialized) return error(-32600, "Initialize first");
		if (method === "tools/list") return { ...base, result: { tools: await tools.listTools() } };
		if (method !== "tools/call") return error(-32601, "Unknown method");
		const { name, arguments: args } = (params ?? {}) as { name?: unknown; arguments?: Record<string, unknown> };
		if (
			typeof name !== "string" ||
			(args !== undefined && (!args || typeof args !== "object" || Array.isArray(args)))
		)
			return error(-32602, "Invalid tool call");
		try {
			return { ...base, result: await tools.callTool(name, args, { signal: closed.signal }) };
		} catch {
			return error(-32602, "Mason tool call failed");
		}
	}
	const off = transport.onMessage((message) => {
		if (isJsonRpcRequest(message))
			void reply(message)
				.then((response) => transport.send(response))
				.catch(() => transport.close());
	});
	transport.onClose(() => {
		off();
		closed.abort();
	});
	await transport.start();
}
