# Run the repository examples

For a new application, start with [Embed Mason](embedding.md). Use this page to run examples from a checkout.

## Run one turn offline

Use Linux, Node.js 26.4 or newer, and npm from the repository root. Mason runs TypeScript from source.

1. Install dependencies:

   ```sh
   npm ci --prefix packages/mason-core
   ```

2. In a fresh checkout, let root-level examples resolve the package's dependencies. Leave an existing `node_modules`
   alone; use a fresh checkout if it contains stale dependencies.

   ```sh
   if [ ! -e node_modules ] && [ ! -L node_modules ]; then
     ln -s packages/mason-core/node_modules node_modules
   fi
   ```

3. Run the offline check:

   ```sh
   npm run check --prefix packages/mason-core
   ```

Look for `turn: done`. The check uses throwaway homes and a scripted model, so it needs no credentials or model server.
To see an extension call an application tool offline instead:

```sh
node --experimental-strip-types examples/custom-tool/main.mts
```

Look for `greet returned: Hello, Mason!`. To run the dream routine example:

```sh
node --experimental-strip-types examples/dream/main.mts
```

To run the polling example, see [Service events](extensions-and-tools.md#service-events).

## Try the terminal example

The [TUI](../../../examples/tui/main.mts) uses a real model. By default it expects Ollama at
`http://127.0.0.1:11434/v1` with `bonsai-2:9b` available. It does not start Ollama or download the model. Run:

```sh
npm run tui --prefix packages/mason-core
```

The TUI uses `~/.mason/tui` unless `MASON_HOME` is set. For embedding in another application, see [Embedding](embedding.md).
For model setup, see [Configuration](configuration.md); for the shared file convention, see [Embed Mason](embedding.md#shared-files).
