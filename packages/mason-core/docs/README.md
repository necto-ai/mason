# Mason

Mason is a Node.js runtime for one agent on one machine, with a conversation that can resume when you reopen the same home.

- [Run one turn offline](getting-started.md#run-one-turn-offline) without a model server or credentials.
- [Chat in a terminal](getting-started.md#chat-in-a-terminal) with a real model.
- [Configure a home](getting-started.md#configure-a-home): choose a model, set up credentials, and find the transcript.
- [Embed Mason](getting-started.md#embed-mason) in your own process.

Your app opens the agent, submits text, and reads transcript entries or watches the conversation change. Mason uses
pi-durable to run turns and save state in SQLite by default; tool calls run on the same machine, starting in the
agent's workspace. The [terminal example](../../../examples/tui/main.mts) is an in-process client, not a separate server.
