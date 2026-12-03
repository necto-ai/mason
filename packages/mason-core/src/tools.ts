import { TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";
import type { MasonExtension } from "./events.ts";

export interface ToolsOptions {
	/** Maximum initial tool declarations, including tool_search and codemode, before extension opt-ins. Defaults to 2. */
	readonly maxDeclared?: number;
}

export function declaredToolLimit(options: { readonly maxDeclared?: unknown } = {}, prefix = ""): number {
	if (options === null || typeof options !== "object" || Array.isArray(options)) {
		throw new TypeError(`${prefix}tools must be an object`);
	}
	const cap = options.maxDeclared === undefined ? 2 : options.maxDeclared;
	if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 1) {
		throw new RangeError(`${prefix}tools.maxDeclared must be a positive safe integer`);
	}
	return cap;
}

export function declareTools(extensions: readonly MasonExtension[], cap: number): readonly MasonExtension[] {
	let remaining = cap - 1;
	return extensions.map((extension) => {
		if (extension.tools === undefined) return extension;
		return {
			...extension,
			tools: extension.tools.map((tool) => {
				if (tool.name === TOOL_SEARCH_TOOL_NAME || tool.deferred || tool.callers?.includes("model") === false)
					return tool;
				return extension.visibleTools?.includes(tool.name) || remaining-- > 0
					? tool
					: { ...tool, deferred: true as const };
			}),
		};
	});
}
