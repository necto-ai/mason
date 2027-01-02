# mason-core

Mason runs one durable agent in your Node.js process. Open the agent, submit input, and read its transcript or watch its
live state. Its conversation resumes from the same home when you reopen it.

## Built with Mason

- [Terminal chat](../../../examples/tui/main.mts) — an in-process client with live conversation updates.
- [Computer use](extensions-and-tools.md#computer-use-in-a-dedicated-helper) — inspect a private Linux desktop from a separate helper.
- [Custom tool](../../../examples/custom-tool/main.mts) — a scripted turn that calls an application tool offline.
- [Calendar event feed](../../../examples/events/main.mts) — a service that emits events to wake the agent.
- [Dream routine](../../../examples/dream/main.mts) — a routine event that wakes the agent to curate memory, skills and issues.

[Run the repository examples](getting-started.md).

## What do you want to build?

- [Embed an agent](embedding.md) in your application.
- [Configure a model, home, or tool discovery](configuration.md).
- [Give the agent your application's tools](extensions-and-tools.md).
- [Wake the agent from a service event](extensions-and-tools.md#service-events).

Mason uses [pi-durable](https://github.com/earendil-works/pi/tree/v1.5.0/packages/durable) for turn execution and
persistence. Read its documentation for the underlying conversation, entry, and watch types.
