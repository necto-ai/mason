import type { Extension, ToolRegistration } from "@earendil-works/pi-durable";
import { TOOL_SEARCH_TOOL_NAME } from "@earendil-works/pi-durable/tool-search";

export interface ToolsOptions {
	/** Maximum initial tool declarations, including tool_search. Defaults to 12. */
	readonly maxDeclared?: number;
}

export function declaredToolLimit(options: { readonly maxDeclared?: unknown } = {}, prefix = ""): number {
	if (options === null || typeof options !== "object" || Array.isArray(options)) {
		throw new TypeError(`${prefix}tools must be an object`);
	}
	const cap = options.maxDeclared === undefined ? 12 : options.maxDeclared;
	if (typeof cap !== "number" || !Number.isSafeInteger(cap) || cap < 1) {
		throw new RangeError(`${prefix}tools.maxDeclared must be a positive safe integer`);
	}
	return cap;
}

export function declareTools<Tool extends ToolRegistration>(
	extensions: readonly Extension<Tool>[],
	cap: number,
): readonly Extension<Tool>[] {
	let remaining = cap - 1;
	return extensions.map((extension) => {
		if (extension.tools === undefined) return extension;
		return {
			...extension,
			tools: extension.tools.map((tool) => {
				if (tool.name === TOOL_SEARCH_TOOL_NAME || tool.deferred || tool.callers?.includes("model") === false)
					return tool;
				return remaining-- > 0 ? tool : { ...tool, deferred: true as const };
			}),
		};
	});
}
