import { defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import type { ComputerOptions } from "../../packages/mason-core/index.ts";

// Fixed reader for approved public pages only. No script or selector comes from the model.
function visibleText() {
	const pieces: string[] = [];
	function visit(node: Node) {
		if (node.nodeType === Node.TEXT_NODE) {
			pieces.push(node.textContent ?? "");
			return;
		}
		if (
			!(node instanceof HTMLElement) ||
			!node.getClientRects().length ||
			getComputedStyle(node).visibility !== "visible" ||
			node.matches("input,textarea,select,[contenteditable]")
		)
			return;
		const block = !getComputedStyle(node).display.startsWith("inline");
		if (block) pieces.push("\n");
		const label = node.getAttribute("aria-label") || node.title;
		if (label) pieces.push(label);
		else if (node instanceof HTMLImageElement) pieces.push(node.alt);
		else if (!node.textContent?.trim() && node.className && !node.querySelector("img, [aria-label], [title]"))
			pieces.push(`[${node.className}]`);
		else node.childNodes.forEach(visit);
		if (block) pieces.push("\n");
	}
	visit(document.body);
	const text = pieces
		.join(" ")
		.replace(/[ \t]+/g, " ")
		.replace(/\s*\n\s*/g, "\n")
		.trim();
	return text.length > 8000 ? `${text.slice(0, 7960)}\n[truncated]` : text;
}

export function pageReader(run: ComputerOptions["run"]) {
	async function read(signal?: AbortSignal) {
		signal?.throwIfAborted();
		const windows = JSON.parse(await run(["agent-desktop", "list-windows"], signal));
		if (
			!windows.data.some((w: { app_name: string; is_focused: boolean }) => w.is_focused && w.app_name === "chromium")
		)
			return "Focus the dedicated browser first.";
		const reply = JSON.parse(
			await run(["agent-browser", "--cdp", "9222", "--json", "eval", `(${visibleText.toString()})()`], signal),
		);
		if (!reply.success || typeof reply.data?.result !== "string") return "Page unavailable";
		return reply.data.result.slice(0, 8000);
	}
	const tool = defineTool({
		name: "read_page",
		description:
			"Read compact full-page text, titles and icon classes from the current public page, including below the fold. Use for lists, long pages and aggregation. No navigation.",
		parameters: obj({}),
		callers: ["model"],
		executionMode: "sequential",
		replay: "unsafe",
		async execute(_args, _api, context) {
			try {
				return { output: [{ type: "text", text: await read(context.abortSignal) }] };
			} catch {
				context.abortSignal?.throwIfAborted();
				throw Error("Page unavailable");
			}
		},
	});
	return { tool, read };
}
