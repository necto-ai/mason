// A cold process per role, using the same pipe protocol as hermes.py.
import { createInterface } from "node:readline";
import { mason } from "./agents.mjs";

const lines = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const receive = async () => JSON.parse((await lines.next()).value);
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const request = await receive();
const call = async (name, args) => {
	send({ name, arguments: args });
	return (await receive()).text;
};
const final = await mason({ ...request, call }, request.baseUrl, process.cwd(), new AbortController().signal);
send({ final });
