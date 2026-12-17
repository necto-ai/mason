import { defineExtension, defineTool, section, type ToolRegistration } from "@earendil-works/pi-durable";
import { createBashTool, createReadTool } from "@earendil-works/pi-durable/tools";
import { type McpClient, toLlmContent } from "@earendil-works/pi-mcp";
import { obj, str } from "@earendil-works/pi-schema";

const read = createReadTool();
const image = defineTool({
	name: "read_image",
	structuredOutputSchema: read.structuredOutputSchema,
	description: "Read an image on the device as an attachment (JPEG, PNG, GIF or WebP). Use bash for text.",
	parameters: obj({ path: str() }),
	async execute({ path }, api, context) {
		const result = await read.execute({ path }, api, context);
		if (!result.isError && result.output?.[0]?.type !== "image")
			throw new Error("Not a supported image. Use bash for text.");
		return result;
	},
});
export const deviceTools = defineExtension({
	name: "device",
	tools: [
		{ ...createBashTool(), deferred: true },
		{ ...image, deferred: true },
	],
});

export type McpTools = Pick<McpClient, "listTools" | "callTool">;

const MCP_SERVERS_SHOWN = 8;

export async function mcpExtension(servers: Readonly<Record<string, McpTools>>) {
	const names = Object.keys(servers).sort();
	const tools: ToolRegistration[] = [];
	const seen = new Set<string>();
	for (const server of names) {
		const client = servers[server]!;
		if (!/^[a-zA-Z0-9_-]{1,40}$/.test(server) || server.includes("__"))
			throw new TypeError(`Invalid MCP name: ${server}`);
		for (const tool of await client.listTools()) {
			const name = `mcp__${server}__${tool.name}`;
			if (seen.has(name) || !/^[a-zA-Z0-9_-]{1,128}$/.test(name))
				throw new TypeError(`Invalid or duplicate MCP tool: ${name}`);
			seen.add(name);
			tools.push({
				name,
				description: tool.description || tool.name,
				parameters: tool.inputSchema,
				deferred: true,
				async execute(args, _api, context) {
					const result = await client.callTool(tool.name, args as Record<string, unknown>, {
						signal: context.abortSignal,
					});
					return { output: toLlmContent(result), isError: result.isError };
				},
			});
		}
	}
	const shown = names.slice(0, MCP_SERVERS_SHOWN).map((name) => {
		if (name !== "mason") return name;
		const capabilities = [];
		if (seen.has("mcp__mason__set_routine")) capabilities.push("routines");
		if (seen.has("mcp__mason__test_event_filter")) capabilities.push("event filter");
		return `mason (${capabilities.join(", ")})`;
	});
	const serversLine = names.length
		? `Connected MCP servers: ${shown.join(", ")}${names.length > MCP_SERVERS_SHOWN ? ` and ${names.length - MCP_SERVERS_SHOWN} more` : ""}.`
		: "";
	return defineExtension({
		name: "mcp",
		tools,
		sections: [
			section("tools", ({ agent }) => {
				const count = agent.deferred.length;
				const hint = count
					? `Use codemode with searchTools() to discover ${count} deferred tool${count === 1 ? "" : "s"}.`
					: "";
				return [hint, serversLine].filter(Boolean).join(" ") || undefined;
			}),
		],
	});
}
