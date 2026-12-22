# Review and end app access

Both routes require an owner session and use only that owner's grants.

- `GET /_ref/access-endings/review` lists the grants the action covers. Pass
  `action` and, when needed, a `client_id` or one or more `grant_id` query values.
- `POST /_ref/access-endings` records the choices and ends the covered access.
  Send the same `action` and, when needed, `client_id` or a `grant_ids` array in
  the JSON body. Set `dispositions` to a map from grant ID to `keep` or `delete`.

| Action | Grants covered |
| --- | --- |
| `revoke` | The grants named by ID, even if they already ended. |
| `disconnect_client` | The named app's grants that may still allow reads or have no reported deletion completion. |
| `decommission` | All of the owner's grants that may still allow reads or have no reported deletion completion. |

Nothing is preselected. Choose `keep` or `delete` for every covered grant
without an earlier delete request. `keep` does not allow new use. `delete`
records a request; it does not mean the app has received it or deleted its
copies. A delete request cannot be withdrawn. If the review warns a request
has not reached the app, shutting down the server permanently prevents the
app from learning of it through that server.

For `disconnect_client` or `decommission`, `complete: false` means the
choices are recorded, but the server then found a grant that may still
allow reads, or could not check. Review again for grants the choices did
not cover.
`complete: true` is not confirmation that the app deleted its copies.

| Status and code | Meaning |
| --- | --- |
| `400 invalid_request` | Invalid action or identifiers, missing or invalid choices, a choice for a grant outside the action, or an attempt to withdraw an earlier delete request. |
| `404 not_found` | A named grant or app was not found among the owner's grants. |
| `503 temporarily_unavailable` | Grant lifecycle history is unavailable. The response includes `Retry-After: 60`. |
