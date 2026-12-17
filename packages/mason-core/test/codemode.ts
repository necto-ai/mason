import type { FauxStep } from "../index.ts";

export const script = (code: string): FauxStep => ({ call: "codemode", arguments: { code } });

export const bash = (command: string, options: { readonly timeout?: number } = {}): FauxStep => ({
	call: "bash",
	arguments: { command, ...options },
});
