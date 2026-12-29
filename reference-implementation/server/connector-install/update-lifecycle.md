# Connector update lifecycle

One state machine per installed connector. The code follows this table; `test/connector-auto-updater.test.ts`
has a test for each rule that was once a missing cell. State lives in `auto-update-state.ts`, the fence in
`index.ts` (`installEntry`, `swapAdmission`, `reconcileAutoUpdate`).

**Fence.** Every cell that changes the package runs under the install lock plus the connector's lifecycle lock.
A sync launch takes the same lifecycle lock, so nothing launches between the checks and the activation.
Facts read before the fence (the owner switch, how the last syncs ended, the classified manifest, whether the
person may still change things, whether the install still exists) are read again inside it, where the package changes.
Automatic updates, rollback and Update all rows also ask `hasActiveRun` inside the lock. That finds a sync admitted
before the lock was taken; a sync that starts later waits for the lock. The check is made once, when the row is
installed. A sync that is admitted after the install finishes runs on the new version and is judged as a first sync.
It is not a lock held for the length of every sync: the run's own lock ends after admission.

**What installs without review.** `update-classifier.ts` is the one judge, for automatic updates and for bulk or
unnamed manual ones. An update within the same major version installs, unless it needs the person (another kind of
sign-in, or a new required sign-in value), asks for different access, stops copying a stream or field, names its
records differently, comes from another publisher or source, or has a top-level, stream or capability key the classifier does not
know. A new major version waits.
A new stream installs; one marked off at first is also left off for sources that already exist
(`new-streams-off.ts`). A hold or a failed install records the rule's number (`UPDATE_RULE`). A record with another
number, or none, is judged again once. Skipped, blocked and attempt records are not.

**States.** F is the active digest before an update, D the update.

| State | What is true |
|---|---|
| Offered | F active, D offered, nothing in flight |
| Intent | write-ahead intent recorded and attempt counted, nothing downloaded or activated |
| Staged | D downloaded and verified, not published |
| Activated | D active, manifest registration or the phase write still to do (a stop leaves this) |
| Verifying | D active, phase `verifying-first-sync`, F kept as `previous` |
| Verified | D active, no phase |
| Rolled back | F restored, D skipped (or retry gated), phase `verifying-rollback-sync` |
| Removed | no active install, uninstall marker set |

**Rules.**

| State | Auto swap | Manual, same digest as active | Manual, other digest | Bulk row (Update all) | Off | On | Uninstall | Sync result |
|---|---|---|---|---|---|---|---|---|
| Offered | Intent, only if On, not blocked, D not skipped, fewer than two tries, no sync running | n/a (D is not active) | Install D; clears held, failed, blocked, phase; F kept as `previous` | As manual, and the staged files must classify as install-without-review, else refuse and record the hold; needs an existing install; refused with `sync_running` when a sync of the connector is admitted or running (checked under the lifecycle lock). A hold stops only the release it names | No new swap | Swaps resume | Removed | none |
| Intent | refused (`pending`) | cannot interleave (same lock); after a stop, reconcile first | same | same | Activation refused (`switch_off`); intent dropped; **try refunded** (activation provably did not happen) | none | cannot interleave | none |
| Staged | refused | cannot interleave | same | same | Activation refused as above; refunded. A failure before activation that is not the switch keeps the try spent | none | cannot interleave | none |
| Activated | refused | cannot interleave | same | same | n/a (already admitted) | none | cannot interleave | Reconcile re-registers the manifest and writes the phase; if that fails the intent stays and the next reconcile tries again |
| Verifying | refused (`pending`) | **No-op: nothing reinstalled, phase, attempts and `previous` untouched**; an admin's update only lifts a block. An unhealthy active install is a repair: it reinstalls and ends verification (the owner decided) | Replaces D; ends verification; D becomes `previous` | same as manual | Verification and rollback continue (a restore is not an update) | none | Removed | First failed sync of a source that worked before: roll back. First success: Verified |
| Verified | normal Offered rules once a newer D2 is offered | **No-op** | as above | as above | none | none | Removed | none |
| Rolled back | D never again; retry of D only after the restored F syncs again (the guard is written with the rollback and stays when the verification ends with no sync of F) | No-op | Skipped D is refused by every path; a newer G installs and ends the phase | same | no new swap | none | Removed | F syncs: settled, and the gate opens only for a success on F **after F was activated**; F fails too: no blame, one more try after F syncs |
| Removed | nothing (no install) | n/a (nothing is active) | The person pressed Update on the release they were shown: it installs that release again (refused if a different release is current now) | **row fails: not installed; Add is how it comes back** | none | none | n/a | none |

**Reading the table against the review findings.**

- Stale manual Update of the digest an automatic update installed: Verifying x manual same digest.
- Off cancels spending tries: Intent and Staged x Off.
- Update all row after uninstall: Removed x bulk row.
- Update that names no digest: Offered x manual, classified like a bulk row.
- Retry gate after a rollback: Rolled back x sync result; and a restored version that goes a day without a sync keeps the guard.
- Update all while a sync runs: Offered x bulk row.
- A hold on one release and a newer release: Offered x bulk row (one rule, `holdAppliesTo`, for the server and the console rows).
