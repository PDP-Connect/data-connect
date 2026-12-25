# What a connector may read from the server's environment

A connector asks for the variables it wants in its manifest. Asking gives it
nothing. `PDPP_CONNECTOR_ENVIRONMENT_POLICY` is a JSON text that says which
connector gets which variable:

```json
{
  "bindings": [
    {
      "connector_id": "slack",
      "logical_key": "SLACKDUMP_BIN",
      "source": { "kind": "process_env", "key": "SLACKDUMP_BIN" },
      "target_key": "SLACKDUMP_BIN"
    }
  ],
  "proxy_connector_ids": []
}
```

- `connector_id` is the connector that gets the value, and `logical_key` is the
  name its manifest asks for. Both must match.
- `source` is where the value comes from: a variable of the server
  (`process_env`), or a fixed text (`{ "kind": "literal", "value": "..." }`).
- `target_key` is the name the connector's program sees.
- `proxy_connector_ids` lists the connectors that also get the server's proxy
  variables.

## Local folders and helper programs

The place of a connector's local files or helper program is one of these
variables. The server uses the same policy when it checks that the folder or
program is there, before a scheduled sync.

`docker-compose.yml` has a policy for the variables it sets, so a standard Docker
install needs no step:

| Connector | Variables |
| --- | --- |
| `slack` | `SLACKDUMP_BIN` |
| `claude-code` | `CLAUDE_CODE_HOME`, `CLAUDE_CODE_PROJECTS_DIR` |
| `codex` | `CODEX_HOME` |

It stands in `PDPP_CONNECTOR_ENVIRONMENT_POLICY_DEFAULT`, which the server reads
while `PDPP_CONNECTOR_ENVIRONMENT_POLICY` is blank. Your own policy replaces it whole. If you set one and use these connectors
in Docker, add a binding for each variable in the table. Do the same if you run
the server without Docker and set one of these variables, or `CODEX_SESSIONS_DIR`
or `CODEX_STATE_DB`, yourself.

## Sign-in app details

The client ID and client secret of a provider app are entered in Settings, under
Sign-in apps for data sources. A binding for one of them is ignored.
