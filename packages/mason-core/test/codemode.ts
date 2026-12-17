import type { FauxStep } from "../index.ts";

export const script = (code: string): FauxStep => ({ call: "codemode", arguments: { code } });

export const bash = (command: string, options: { readonly timeout?: number } = {}): FauxStep =>
	script(
		`const result = await tools.bash(${JSON.stringify({ command, ...options })});\n` +
			`if (result.exitCode !== 0) throw new Error(result.output || "bash failed");\n` +
			"return result.output;",
	);
