# The server's identity file

Attached desktops trust the server's identity, a key kept in `instance-identity.json` inside the
data folder (`PDPP_DATA_DIR`). The file is outside the database. If it is replaced, attached
desktops stop trusting the server. Invitation links already sent keep working (the server checks a
link against what it stored, not against the key). Only an invitation whose answer was lost before
the change cannot be shown again: pressing "Make invite link" again with the same name makes a new
invitation, and the earlier one, if it was saved, stays under Invitations until the admin cancels it.

## What the server checks

The database records the public fingerprint of the identity the server first started with. On
every start the server compares it with the file:

- The file is missing, or holds another identity: the server does not start. The message names
  `PDPP_DATA_DIR` and the fingerprint the database expects. It does not make a new identity, so
  a wrong or empty folder cannot hide the problem.
- The file matches: the server starts.
- First start on a database that records nothing yet: the server records the fingerprint of the
  file it has (or makes one).

Keep the data folder on a volume that survives a redeploy, and give every server process that
uses one database the same folder. How to mount it: `deploy/docker/README.md`,
`deploy/flyio/README.md` and `deploy/railway/README.md`.

## Accepting a new identity on purpose

Start once with `PDPP_ACCEPT_NEW_INSTANCE_IDENTITY=<the fingerprint in the refusal message>`.
The server then records the identity in the folder as the new one. The value names the identity
being given up, so a wrong value does nothing and the setting is harmless if left in place.
Desktops attached under the old identity must be attached again. Remove the setting after the start.

## Moving an existing server onto a new data folder and keeping its identity

The old identity file is the one in the old container's folder (`/app/data` before the reference
image set `PDPP_DATA_DIR`, otherwise the folder `PDPP_DATA_DIR` named). It is the server's
private key: keep it private, and delete your copy afterwards.

1. Best order: put the old file on the new folder before the new server first starts. The server
   starts under the old identity and records it.
2. If the new server started first, it made a new identity and recorded it. Put the old file in
   the folder in its place (same file name, mode `600`), then start once with
   `PDPP_ACCEPT_NEW_INSTANCE_IDENTITY=<the fingerprint of the identity it made>`, which the refusal
   message prints. The server then runs under the old identity and keeps starting without the
   setting.

On Docker, copy with `docker cp` and a named volume (see `deploy/docker/README.md`). On Railway,
write to `"${PDPP_DATA_DIR:-/var/lib/pdpp}/instance-identity.json"` with `railway ssh`
(see `deploy/railway/README.md`). Both orders are tested on SQLite and PostgreSQL in
`reference-implementation/test/instance-identity-pin.test.ts`.
