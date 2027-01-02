import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { string, tool } from "./desktop.mjs";

export const toolperf = [
	"err_python_env",
	"err_replay_patch",
	"err_ambiguous_edit",
	"err_case_search",
	"err_hidden_search",
	"err_big_output",
	"err_multi_dir",
	"err_inline_script",
	"err_big_file_read",
];

// Use the upstream fixture builder, unmodified prompts, and SUCCESS functions from the pinned checkout.
// Only the disposable container sees the task files. Keep the scorer outside its filesystem.
export async function upstreamTask(name, run, shell, filter = false) {
	const path = `${process.env.HERMES_SOURCE}/evals/toolperf_abeval/ab_eval.py`;
	const source = await readFile(path, "utf8");
	const prompt = await run(
		"python3",
		"-I",
		"-c",
		`__name__="fixture"
${source}
make_sandbox(Path('/work'))
print(TASKS[sys.argv[1]].replace('{WORK}', '/work'), end='')
`,
		name,
	);
	const integer = { type: "integer", minimum: 1 };
	const patch = `import sys,pathlib
p=pathlib.Path(sys.argv[1])
before,after=sys.argv[2:]
text=p.read_text()
if not before or text.count(before)!=1: print('Expected one exact match')
else:
 p.write_text(text.replace(before,after))
 print('Patched')`;
	const read = `import sys,itertools
at,size=int(sys.argv[2])-1,min(500,int(sys.argv[3]))
with open(sys.argv[1]) as f:
 lines = (line for line in f if sys.argv[4] in line)
 print(''.join(itertools.islice(lines,at,at+size))[:24000])`;
	return {
		prompt,
		instructions:
			"Use the supplied tools in the isolated /work workspace. Verify changes and give the requested answer briefly.",
		tools: [
			...shell.tools,
			filter
				? tool(
						"read_file",
						"Read a file. For large files set contains to a literal substring to return only matching lines, or empty for all lines. 1-based offset in results. Up to 500 lines and 24000 characters.",
						{ path: string, contains: string, offset: integer, limit: integer },
					)
				: tool("read_file", "Read lines starting at a 1-based offset. Up to 500 lines and 24000 characters per call.", {
						path: string,
						offset: integer,
						limit: integer,
					}),
			tool("patch", "Replace one exact, unique block of file text.", { path: string, before: string, after: string }),
		],
		async call(op, a) {
			if (op === "shell") return shell.call(op, a);
			const args =
				op === "read_file"
					? [read, a.path, String(a.offset), String(a.limit), filter ? a.contains : ""]
					: [patch, a.path, a.before, a.after];
			return run("python3", "-I", "-c", ...args);
		},
		async verify(final) {
			const files = {};
			for (const file of ["config.py", "versions.txt", "handlers.py"]) {
				const text = await run("cat", "--", `proj/${file}`).catch(() => null);
				if (text !== null) files[file] = text;
			}
			const score = execFileSync(
				process.env.HERMES_PYTHON,
				[
					"-I",
					"-c",
					`
import tempfile,json,runpy,sys
from pathlib import Path
success=runpy.run_path(sys.argv[1])["SUCCESS"]
name,final,files=json.load(sys.stdin)
with tempfile.TemporaryDirectory() as root:
    work=Path(root)
    (work / "proj").mkdir()
    for file,text in files.items():
        (work / "proj" / file).write_text(text)
    try: print(int(success[name](final,work)))
    except FileNotFoundError: print(0)`,
					path,
				],
				{ input: JSON.stringify([name, final, files]), encoding: "utf8", timeout: 5000 },
			);
			const pass = score.trim() === "1";
			// The upstream ambiguous-edit check uses a marker only. Also check the actual file.
			const edited =
				name !== "err_ambiguous_edit" ||
				(/def slow_handler\(\):\s+timeout = 60\b/.test(files["handlers.py"]) &&
					files["handlers.py"].match(/timeout = 10\b/g)?.length === 2);
			return { category: "toolperf", upstream: pass, pass: pass && edited };
		},
	};
}
