# @pdpp/cli

Command-line tools for PDPP providers.

## Status

This package is the public npm home for the `pdpp` command. The CLI
supports these command namespaces:

- **`pdpp read <schema|streams|query-records|fetch|field-window|search|aggregate> <provider-url>`** —
  reads data with the scoped access that `pdpp connect` or `pdpp token` stored. See
  "Read selectors, completeness, and errors" below.

- **`pdpp connect <provider-url>`** — delegated access, for a server that
  offers agent connect (others are refused before any approval): discovers provider
  metadata, self-registers a public client when the AS advertises dynamic
  registration, asks the owner to approve scoped access in the browser, and
  stores scoped client credentials in the project-local `.pdpp/` cache without
  asking for an owner bearer token.

- **`pdpp owner-agent <onboard|status|control|connectors|setup|export|revoke>`** — trusted owner-agent
  onboarding for a local assistant the operator has authorized to act on their behalf.
  This is owner-level local automation, deliberately separate from the default
  grant-scoped `pdpp connect` path; ordinary agents should not use it.
  `onboard <entrypoint-url>` discovers the `pdpp_owner_agent_onboarding`
  advisory block (falling back to the RFC 8628 device-authorization shape in
  authorization-server metadata), runs browser-mediated owner approval, and
  writes the issued credential to a local file with `0600` permissions. The
  bearer is never printed; only the verification URL, code, and non-secret
  status are shown. The credential defaults to `~/.pdpp/owner-agents/<host>.json`; pass
  `--credential-file` to choose another location. Later commands use the only
  credential saved in `~/.pdpp/owner-agents` and say which server that is; if
  there are several, name the server with `--entrypoint` or the file with
  `--credential-file`. `revoke` always needs one of the two, and leaves the file
  in place. The file stores the
  bearer as top-level `access_token` for local agents. `status` introspects the
  stored credential. `control` lists the non-secret owner-agent control
  capabilities (`GET /v1/owner/control`) and configured connection instances
  (`GET /v1/owner/connections`) — each connection's `connection_id`, connector,
  and label/label-needed state — so a trusted agent can discover what it can do
  and what is configured without printing the bearer. `connectors list`,
  `connectors search <query>`, and `connectors explain <connector-id>` read the
  non-secret connector-template catalog (`GET /v1/owner/connector-templates`) so
  a human or agent can discover Amazon/Gmail/Slack-like setup options before
  starting anything. These discovery commands are read-only and do not mint
  enrollment codes. `setup <connector-id>` is the start command: it requests the
  same non-secret connection setup plan and next-step contract the console
  add-source flow and owner-agent REST surface, by calling the shared server
  planner (`POST /v1/owner/connections/intents`). It sends the stored bearer only
  as an `Authorization` header, formats the plan's support state (`supported`,
  `proof-gated`, `unsupported`, `deployment-blocked`), modality, and primary
  owner next step, and surfaces owner-openable setup material (enrollment codes,
  enroll endpoints, runbook paths) when present. Pass `--display-name <name>` to
  label the resulting connection. Each collector setup creates a new source
  when the code is used. To pair an existing source again, pass
  `--connection-id <id>` and check the name and id before using the code.
  Omit `--display-name` to keep the source name. The setup plan never
  includes provider secrets, owner cookies, browser cookies, or grant-scoped MCP
  bearer material, and the bearer is never printed. `revoke` deletes its
  dynamically registered client via the owner-session-gated RFC 7592 dashboard
  path; run `pdpp ref login <authorization-server>` first or provide
  `PDPP_OWNER_SESSION_COOKIE`. Owner-agent bearers are REST/control-plane
  credentials; `/mcp` rejects them. Routine chat-hosted and task-scoped agents
  should use the grant-scoped `pdpp connect` / MCP path instead, not an owner
  bearer.

- **`pdpp collector <setup|run|connectors|logout|advertise|enroll>`** — operator surface for the
  local collector runner. Pairs a host the operator controls (Claude Code or
  Codex CLI data) with a remote PDPP reference deployment via device-scoped
  enrollment, then runs connectors that the provider/control-plane container
  cannot run on its own. The runner ships separately as
  `@pdpp/local-collector` and owns the `pdpp-local-collector` binary; `pdpp
  collector ...` is a slim `@pdpp/cli` shim. It works only when both packages are
  installed: `npm i -g @pdpp/cli @pdpp/local-collector`.
  Public onboarding should use `npx -y @pdpp/local-collector ...` or
  `npm i -g @pdpp/local-collector`, unless the operator intentionally wants
  the `@pdpp/cli` shim.

- **`pdpp ref ...`** — reference operator diagnostics over `_ref` routes on a
  running reference deployment. Current subcommands: `pdpp ref run timeline
  <run-id>`, `pdpp ref grant timeline <grant-id>`, `pdpp ref trace show
  <trace-id>`, each with `--as-url <url>` or `PDPP_AS_URL` set to the server's
  address. Requires `PDPP_OWNER_SESSION_COOKIE` when owner auth is enabled.
  These are reference-only operator tools, not core PDPP protocol.

## Install

Node.js 22.14 or newer.

```bash
# @pdpp/cli package, npx-launched pdpp binary
npx -y @pdpp/cli --help
```

From a checkout of this repository, after `pnpm install` at the root, the pnpm
workspace links the binary into the root `node_modules/.bin`:

```bash
# @pdpp/cli package, workspace-launched pdpp binary
npx --no-install pdpp ref run timeline <run-id> --as-url <url>
```

The public command surface is still the `pdpp` binary; `npx --no-install` is
only the local workspace launcher.

The local collector runtime is a separate public package:

```bash
# @pdpp/local-collector package, npx-launched pdpp-local-collector binary
npx -y @pdpp/local-collector advertise

# @pdpp/local-collector package, installs the pdpp-local-collector binary
npm i -g @pdpp/local-collector
pdpp-local-collector advertise
```

## Ownership And Publishing

The intended npm scope is `@pdpp`, owned by the durable PDPP/Vana project
organization rather than an individual maintainer. `@pdpp/cli`, `@pdpp/mcp-server`
and `@pdpp/read-core` publish from PDP-Connect/data-connect, in lockstep with the
collector packages: semantic-release runs in `.github/workflows/npm-release.yml`
with npm trusted publishing/OIDC and registry provenance. Versions up to 1.8.0
were published from PDP-Connect/pdpp; the first release from this repository is
above 2.5.2.

Each package's trusted publisher must name this repository and workflow, with
npm CLI 11.5.1+:

```bash
# npm trust commands for the three package publisher configs
npm trust github @pdpp/cli --repo PDP-Connect/data-connect --file npm-release.yml
npm trust github @pdpp/mcp-server --repo PDP-Connect/data-connect --file npm-release.yml
npm trust github @pdpp/read-core --repo PDP-Connect/data-connect --file npm-release.yml
npm trust list @pdpp/cli
```

The existing organization `NPM_TOKEN` may be used only to bootstrap first
package creation or recover from an emergency publishing incident. It is not the
steady-state release credential. If used, it must be granular,
automation-scoped, time-limited, rotated after use, and removed from the normal
release path once npm trusted publishing is verified.

## Save a copy of everything

`pdpp owner-agent export --to <new-folder>` writes every record and every
attached file of every connection of the person whose credential it uses (see
`pdpp owner-agent onboard`), as files other programs can open. With 500 or more
connections it calls itself incomplete. The folder above `<new-folder>` must
exist.


```text
<new-folder>/
  contents.json            what is in the export, with counts and SHA-256 sums
  <connection>/
    <kind>.jsonl           one record per line, as the server returns it
    files/                 the attached files, named after their `blob_id`
```

Names are written in small letters, with `-` for other characters. A connection
or kind without records has no folder or file.

The folder must not exist yet; an export never writes into one that does. It
may hold private data, so only the account that ran the command can read it
(on Windows the rights of the folder above apply).

`INCOMPLETE.txt` stays in the folder until the last check has passed: for every
kind the number of records written must be the number the server says it holds.
If the server does not say, the output says that. When something could not be
read, the rest is still written, the output and `contents.json` name what is
missing, and the exit code is 7. `--format json` prints the contents as JSON.

Records may change while an export runs. A kind that changes while it is read is
read again, up to four times; there is no single moment that holds for all kinds.
Not in the export: deleted records, settings, saved sign-ins, setups that were
given up, and records of a kind that a source had once and no longer has: the
server does not list those kinds.

## Read selectors, completeness, and errors

Every `pdpp read` command accepts `--connection-id <id>`, and every command
except `search` accepts `--connector-id <id>` (the search endpoints select
sources by connection only). These selectors pass through to the server and narrow
the read. The CLI does not guess a connection or retry an ambiguous read;
errors preserve the server's `available_connections` choices.
Unknown flags fail before a request and list the valid flags for that command.

A read writes rows to stdout only when it is complete or `--allow-partial` was
given; a refused read writes nothing to stdout.
A read is incomplete when the server returns a `partial_results` warning. An
incomplete read returns `incomplete_results` and exits 7 in JSON, JSONL, and table
formats, even when the page also carries a `next_cursor`. Use `--allow-partial`
to accept a valid partial page with exit 0 and a stderr warning.
`query-records`, `search` and other list responses always refuse malformed
pages, including repeated cursors and `has_more: true` without a usable
`next_cursor`. Empty or non-JSON success bodies are refused by all read commands.
A complete page with `has_more` and `next_cursor` exits 0; use the cursor for
the next request. There is no automatic cross-connection paging.

With `--data`, stdout holds only the rows of a list; for a single record or a summary it holds the whole answer. The next page cursor or next changes-since token is printed on stderr when available.

`--allow-partial` and `--data` are switches. A bare switch means true; an
explicit value must be inline (`--allow-partial=false`). A switch never takes
the next argument, so `pdpp read search <provider-url> --allow-partial false`
searches for `false`.

In JSON mode (the default), read failures write a JSON object to stderr with
`code`, `message`, `status`, `param`, `request_id`, and `retryable`. Unavailable
values are null. Connection choices are included when supplied by the server.
JSONL and table modes write concise one-line errors to stderr.
The following exit codes apply to `pdpp read`:

| Exit code | Meaning |
| --- | --- |
| 0 | Success, including explicitly accepted partial results |
| 1 | Other HTTP failure |
| 2 | Invalid arguments or unavailable cached credentials |
| 3 | Authentication failure (HTTP 401) |
| 4 | Insufficient scope (HTTP 403) |
| 5 | Not found (HTTP 404) |
| 6 | Network failure |
| 7 | Incomplete results |
