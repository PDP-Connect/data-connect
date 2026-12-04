# Run PDPP client conformance against DataConnect

This run starts the DataConnect `pdpp-mcp-server` executable with a disposable credential cache. The PDPP suite's loopback server supplies synthetic records and captures the executable's HTTP reads. The adapter calls `query_records` over MCP stdio and translates the result into the suite's client interface. Authorization, automatic synchronization, and stored-data behavior require a client that performs those operations.

## Build and run

The results below use the PDPP suite at commit `addb37ab1dd8ee3b158140652e5f6ba97437fc3b`, which gives each client case an isolated fixture and credential. [PDPP suite revision](https://github.com/PDP-Connect/pdpp/tree/addb37ab1dd8ee3b158140652e5f6ba97437fc3b/packages/conformance-suite)

From a PDPP checkout, fetch the suite revision and create a separate worktree:

```sh
git fetch https://github.com/PDP-Connect/pdpp.git pull/459/head
git worktree add --detach ../pdpp-client-suite addb37ab1dd8ee3b158140652e5f6ba97437fc3b
cd ../pdpp-client-suite
pnpm install --frozen-lockfile
```

Build the DataConnect client from the DataConnect checkout using Node `24.22.1` and pnpm (`corepack enable` provides the version `package.json` pins):

```sh
pnpm install --frozen-lockfile --ignore-scripts
pnpm --dir reference-implementation/vendor/cli run build
pnpm --dir reference-implementation/vendor/read-core run build
pnpm --dir reference-implementation/vendor/mcp-server run build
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

The pinned implementation and the client built at `ae7496e3274770e8cce33a60b246fabe8c676473` each passed 5 cases, failed 3, skipped 112 and reported one unsupported. The adapter identifies the deployment by hashing the target revision, Node version, dependency lock, package manifests and built JavaScript and JSON for the MCP server, CLI and read-core. A separate digest identifies the adapter and its fixture source. [Historical client results](pdpp-core-evidence/client-59a3fb48.json) · [Current client results](pdpp-core-evidence/client-ae7496e3.json)

All three failures concern version negotiation. The outgoing request omits `PDPP-Version`. The client delivers records when the response omits confirmation or names a different version identifier. To inspect all four version responses through the same executable, including the matching control, use:

```sh
PDPP_CORE_CHECKOUT="$PWD" pnpm test:scratch -- node --import tsx \
  --input-type=module -e '
    const { observeReadVersion } = await import(process.argv[1]);
    console.log(JSON.stringify(await observeReadVersion(), null, 2));
  ' "$dataconnect_checkout/reference-implementation/examples/core-conformance-client.mjs"
```

Set the same `PDPP_DATACONNECT_CHECKOUT` override for the pinned comparison. Each row reports the response field, the field observed on the outgoing request, the tool's success flag, and whether the tool handed out that response's unique fixture record. The diagnostic stops if any trial produces anything other than one new GET to the fixture stream.

## Source check on the released server

The server identified by public discovery at `dataconnect.vivid.fish` reported revision `833207b332a36f3a81cee103a1f4b625a267c3ef`. A disposable local build of that revision seeded nine synthetic GitHub records across two streams. Its exported declaration passed validation. All three selected discovery and connector requests returned HTTP 200. The operator had supplied an incomplete endpoint inventory. Both first-page owner reads returned HTTP 400 with the literal Core version, leaving zero records validated and an overall incomplete result. [Source report](pdpp-core-evidence/source-833207b3.json)

To reproduce, start that release with a fresh database, run its GitHub seed, and use the nested `source_declaration` from `GET /connectors/github`. Serialize the nested object with `JSON.stringify` and serve those bytes locally. Their SHA-256 is `37ede3fec6252e2656bb3d5e38a4f5574fc5e9640b8b10d4b6ff35cce25c5bc0`. Use a disposable owner credential. List the AS and RS discovery documents and the connector URL as the three public GET endpoints, set `endpoint_inventory.complete` to `false`, and point `query_base` at the local RS's `/v1`. [Source manifest and command at the tested suite revision](https://github.com/PDP-Connect/pdpp/blob/ae30b27bf2cef2a786b7d02106e4a6fd4dba6232/packages/conformance-suite/SOURCE.md)

A separate control on the same seeded server used the release's own `2026-04-06` contract and required `connector_id`. The five repository records validated. The third starred record had a null language where the seed declaration required a string. This control describes the GitHub seed on that release. The Core report above counts only unmodified Core requests.
