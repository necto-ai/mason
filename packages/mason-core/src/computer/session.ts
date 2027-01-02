import { setTimeout as delay } from "node:timers/promises";
import { defineTool } from "@earendil-works/pi-durable";
import { arr, obj, str } from "@earendil-works/pi-schema";
import { browser, desktop, redact, type Target } from "./snapshot.ts";

export interface ComputerOptions {
	/** Execute an argv vector on one isolated display. Bound time and output at the transport. */
	readonly run: (argv: readonly string[], signal?: AbortSignal) => Promise<string>;
	/** Attach agent-browser only to the same visible, single-page Chromium. */
	readonly cdp?: number;
	/** Optional bounded text projection of approved Chromium pages, shown alongside compact controls. */
	readonly pageText?: (signal?: AbortSignal) => Promise<string>;
	/** Allow the model to request unredacted PNGs of the focused guest window. */
	readonly visual?: boolean;
	/** Change on every control handoff or screen replacement. */
	readonly revision?: () => number;
	readonly launch?: (app: string, signal?: AbortSignal) => Promise<void>;
	readonly open?: (url: string, signal?: AbortSignal) => Promise<void>;
}

const description =
	"Control a dedicated Linux desktop. actions is an array of 0-4 strings. [] observes. Use click REF, type REF TEXT, focus TITLE (e.g. focus Browser), key KEY or find TEXT. Refs like #4 expire after each call. Type replaces the whole field. TEXT is literal, without enclosing quotes. Batch only field edits. Verify displayed values before clicking in a separate call. Inspect new state before further actions. Each call returns focused UI and window titles.";
type Bounds = { x: number; y: number; width: number; height: number };
type Window = { bounds?: Bounds; id?: string; title: string; app_name: string; is_focused: boolean };

export function createComputerSession(options: ComputerOptions) {
	const { cdp, visual, pageText, revision, open } = options;
	if (cdp !== undefined && (!Number.isInteger(cdp) || cdp < 1 || cdp > 65535))
		throw new RangeError("Invalid CDP port");
	let serial = 0;
	let seen = revision?.();
	async function run(argv: string[], signal?: AbortSignal) {
		if (seen !== revision?.()) throw Error("Control changed");
		return options.run(argv, signal);
	}
	let busy = false;
	let focused: string | undefined;
	let previous = "";
	let frame: Bounds | undefined;
	async function capture(signal?: AbortSignal) {
		if (busy || !focused) throw Error("Observe a focused window first");
		busy = true;
		frame = undefined;
		targets.clear();
		try {
			signal?.throwIfAborted();
			const list = JSON.parse(await run(["agent-desktop", "list-windows"], signal));
			const active: Window | undefined = list.data?.find((w: Window) => w.is_focused);
			if (active?.id !== focused || !active?.bounds) throw Error();
			const png = JSON.parse(await run(["agent-desktop", "screenshot", "--window-id", focused], signal)).data;
			if (
				png?.format !== "png" ||
				png.scale_factor !== 1 ||
				png.width !== active.bounds.width ||
				png.height !== active.bounds.height ||
				typeof png.data !== "string" ||
				png.data.length > 2_000_000
			)
				throw Error();
			signal?.throwIfAborted();
			frame = active.bounds;
			return png.data as string;
		} catch {
			signal?.throwIfAborted();
			throw Error("Window capture unavailable. Observe again.");
		} finally {
			busy = false;
		}
	}
	const targets = new Map<string, Target>();
	const register = (target: Target) => {
		const key = `#${++serial}`;
		targets.set(key, target);
		return key;
	};

	async function actions(batch: readonly string[], signal?: AbortSignal, driver = "computer") {
		if (busy) return "Wait for the previous call";
		const lastFrame = frame;
		frame = undefined;
		if (!Array.isArray(batch) || batch.length > 4 || batch.some((a) => typeof a !== "string" || a.length > 1000)) {
			targets.clear();
			return "Expected up to four short actions. Observe again.";
		}

		let attempted = false;
		async function cli(web: boolean, ...args: string[]) {
			signal?.throwIfAborted();
			if (args[0] !== "snapshot" && args[0] !== "list-windows") attempted = true;
			const prefix = web ? ["agent-browser", "--cdp", String(cdp), "--json"] : ["agent-desktop"];
			const result = JSON.parse(await run([...prefix, ...args], signal));
			if (!(web ? result.success : result.ok)) throw Error("UI action failed");
			return result.data;
		}

		const filter = batch.length === 1 && batch[0].startsWith("find ") ? batch[0].slice(5) : "";
		async function observe() {
			targets.clear();
			const windows: Window[] = await cli(false, "list-windows");
			const active = windows.find((w) => w.is_focused);
			focused = active?.id;
			const titles = windows
				.map((w) => (w.is_focused ? "Focused: " : "Other: ") + redact(w.title))
				.join(" | ")
				.slice(0, 400);
			if (!focused) return `${titles}\nNo identifiable focused window. Use focus TITLE or observe again.`;
			const read = cdp && active?.app_name === "chromium" && !filter ? pageText : undefined;
			let view =
				cdp && active?.app_name === "chromium"
					? browser(await cli(true, "snapshot", ...(read ? ["-i", "-c"] : [])), register, filter, !!read)
					: desktop((await cli(false, "snapshot", "--max-depth", "30")).tree, register, filter);
			const visible = new Set(view.match(/#\d+\b/g) ?? []);
			for (const id of targets.keys()) if (!visible.has(id)) targets.delete(id);
			if (read) {
				const text = redact(await read(signal));
				view = `${text.length > 6000 ? `${text.slice(0, 5960)}\n[truncated]` : text}\nControls:\n${view}`;
			}
			const screen = `${titles}\n${view}`;
			const stable = screen.replace(/#\d+\b/g, "#");
			const repeated = stable === previous;
			previous = stable;
			if (!targets.size && windows.length > 1 && !filter)
				return `${screen}\nRead the visible text above. Use focus TITLE to switch windows.`;
			return repeated ? `Unchanged. Check the visible values before repeating an action.\n${screen}` : screen;
		}
		async function checkFocus() {
			const windows: Window[] = await cli(false, "list-windows");
			const current = windows.find((w) => w.is_focused);
			if (!focused || !current || current.id !== focused) throw Error("Focus changed");
			return current;
		}
		async function act(line: string) {
			const [op, ref, ...words] = line.split(" ");
			let start: typeof open;
			if (driver === "browser" && op === "open") start = open;
			if (driver === "desktop" && op === "launch") start = options.launch;
			if (start && ref && !words.length) {
				attempted = true;
				return start(ref, signal);
			}
			if (op === "focus" && ref && !ref.startsWith("-")) return cli(false, "focus-window", "--title", line.slice(6));
			if (op === "key" && ref && /^[a-z0-9][a-z0-9+_-]*$/i.test(ref)) {
				await checkFocus();
				return cli(false, "--headed", "press", ref);
			}
			if (driver !== "desktop" && cdp && (line === "back" || /^scroll (up|down)$/.test(line))) {
				if ((await checkFocus()).app_name !== "chromium") throw Error("Browser not focused");
				return line === "back" ? cli(true, "back") : cli(true, "scroll", ref);
			}
			if (op === "pixel" && lastFrame && batch.length === 1 && /^\d+,\d+$/.test(ref)) {
				const { x, y, width, height } = lastFrame;
				const [dx, dy] = ref.split(",").map(Number);
				const { bounds } = await checkFocus();
				if (
					!bounds ||
					bounds.x !== x ||
					bounds.y !== y ||
					bounds.width !== width ||
					bounds.height !== height ||
					dx >= width ||
					dy >= height
				)
					throw Error("Invalid or stale coordinates");
				return cli(false, "--headed", "mouse-click", "--xy", `${x + dx},${y + dy}`);
			}
			// Some models copy just the digits of a displayed ref. Never resolve outside the current view.
			const target = targets.get(/^\d+$/.test(ref) ? `#${ref}` : ref);
			if (!target) throw Error("Unknown or expired reference");
			const { web, id, role } = target;
			if (driver !== "computer" && web !== (driver === "browser")) throw Error("Wrong driver");
			await checkFocus();
			if (web && op === "hover" && !words.length) return cli(true, "hover", id);
			if (web && op === "select" && words.length && !words[0].startsWith("-"))
				return cli(true, "select", id, words.join(" "));
			if (op === "type" && words.length && !words[0].startsWith("-"))
				return cli(web, web ? "fill" : "set-value", id, words.join(" "));
			// AT-SPI's default cell action can activate the old selection in GTK.
			if (op === "click" && !words.length)
				return cli(web, ...(!web && role === "cell" ? ["--headed"] : []), "click", id);
			throw Error("Unknown action");
		}
		busy = true;
		try {
			let failure = "";
			const current = revision?.();
			if (current !== seen) {
				seen = current;
				previous = "";
				focused = undefined;
				return `Control changed. Actions held. ${await observe()}`;
			}
			if (filter || (batch.length === 1 && batch[0] === "observe")) return await observe();
			for (const [i, line] of batch.entries()) {
				try {
					if (batch.length > 1 && !line.startsWith("type ")) {
						failure = `Action ${i + 1} and following actions held. Inspect the fields, then issue one action.\n`;
						break;
					}
					await act(line);
				} catch {
					failure = `Stopped at action ${i + 1}. Recheck state and references. Do not retry unverified writes.\n`;
					break;
				}
			}
			if (batch.length) await delay(220, undefined, { signal });
			return failure + (await observe());
		} catch {
			targets.clear();
			focused = undefined;
			signal?.throwIfAborted();
			return `Observation unavailable. Inspect again before acting.${attempted ? " Delivery unknown." : ""}`;
		} finally {
			busy = false;
		}
	}
	function driver(name: string, scope = "") {
		return defineTool({
			name,
			description: [
				scope,
				name === "browser" && open && "Use open URL to navigate.",
				name === "desktop" && options.launch && "Use launch NAME for approved applications.",
				description,
				cdp &&
					name !== "desktop" &&
					"In Chromium also use back, hover REF, scroll up, scroll down or select REF LABEL.",
				visual === true &&
					'For inaccessible UI only, request ["screenshot"] after observing. Use ["pixel x,y"] once on the very next call, relative to the PNG. Never capture private content.',
			]
				.filter(Boolean)
				.join(" "),
			callers: name === "computer" ? ["model"] : ["model", "tools"],
			executionMode: "sequential",
			replay: "unsafe",
			parameters: obj({ actions: arr(str(), { maxItems: 4 }) }),
			async execute(args, _api, context) {
				if (visual && seen === revision?.() && args.actions.length === 1 && args.actions[0] === "screenshot")
					return { output: [{ type: "image", mimeType: "image/png", data: await capture(context.abortSignal) }] };
				return { output: [{ type: "text", text: await actions(args.actions, context.abortSignal, name) }] };
			},
		});
	}
	return {
		tool: driver("computer"),
		tools: [driver("desktop", "Native dialogs."), driver("browser", "Visible Chromium.")],
		actions,
	};
}
