# Run PDPP client conformance against DataConnect

This run starts the DataConnect `pdpp-mcp-server` executable with a disposable credential cache. The PDPP suite's loopback server supplies synthetic records and captures the executable's HTTP reads. The adapter calls `query_records` over MCP stdio and translates the result into the suite's client interface. Authorization, automatic synchronization, and stored-data behavior require a client that performs those operations.

## Build and run

Use a PDPP checkout with the client-role suite and the `CL-32/pins-http-version-on-record-read` and `CL-32/rejects-unconfirmed-http-version-on-record-read` cases. Install that checkout's dependencies with `pnpm install --frozen-lockfile`.

Build the DataConnect client from the DataConnect checkout using Node `24.22.1` and npm:

```sh
npm ci --allow-git=root --no-audit --no-fund --ignore-scripts \
  --workspace @pdpp/cli --workspace @pdpp/read-core --workspace @pdpp/mcp-server
npm run build --workspace @pdpp/read-core
npm run build --workspace @pdpp/mcp-server
dataconnect_checkout="$PWD"
```

From the PDPP checkout, run the suite with the DataConnect adapter:

```sh
PDPP_CORE_CHECKOUT="$PWD" pnpm test:scratch -- node --import tsx \
  packages/conformance-suite/src/cli.ts \
  --target "$dataconnect_checkout/reference-implementation/examples/core-conformance-client.mjs" \
  --json client-conformance.json --requirements-json client-requirements.json
```

The suite exits with `1` when a requirement fails and `2` when executable evidence is incomplete without a failure. The full results record the cases that ran and the applicable clauses each case exercised.

## Reproduce the pinned comparison

Use DataConnect commit `59a3fb480e7f3e2d68d46b1e4ee2cb23d505d113`, the target pinned by the PDPP suite's reference deployment. Build the three packages in an isolated checkout of that commit using the same commands above. Set `PDPP_DATACONNECT_CHECKOUT` to its absolute path when running the suite and keep `--target` pointing to this newer checkout's adapter file.

The version cases fail at that pin. The outgoing request omits `PDPP-Version` and `query_records` reports success when the response omits it. To inspect all four version responses through the same executable, including the matching control, use:

```sh
PDPP_CORE_CHECKOUT="$PWD" pnpm test:scratch -- node --import tsx \
  --input-type=module -e '
    const { observeReadVersion } = await import(process.argv[1]);
    console.log(JSON.stringify(await observeReadVersion(), null, 2));
  ' "$dataconnect_checkout/reference-implementation/examples/core-conformance-client.mjs"
```

Set the same `PDPP_DATACONNECT_CHECKOUT` override for the pinned comparison. Each row reports the response field, the field observed on the outgoing request, the tool's success flag, and whether the tool handed out the fixture record.
