# Access lock order model

A TLA+ model of the row-lock order that `server/auth.ts` uses when it removes an app's access
(`endAppAccessPostgres`) while the app's refresh token rotates (`issuePostgresRefreshGrantAccessToken`,
`issuePostgresRefreshPackageAccessToken`). The order itself is written above `lockAccessRows`.

Each transaction takes its row locks one at a time, waits when another transaction holds the row, and
releases all of them at commit. Postgres ends a lock cycle by aborting one side. The promise is that no
state exists where each side waits for the other, which the checker reports as a deadlock.

| Row | Stands for |
|---|---|
| `R` | the refresh rows |
| `T` | the tokens |
| `M` | the package's active member rows |
| `P` | the package |
| `G` | the grant |

Rotation takes `R`, then `G` (a grant's refresh token) or `P` (a package's). The removal takes
`R, T, M, P, G` (`RemovalOrder = "new"`) or, as it did before, `P, G, R, T, M` (`"old"`).

Run (pinned `everystate@0.4.2`, from this directory):

```sh
for c in base-G1 base-G2 base-P1 base-P2 M-OldOrder-G M-OldOrder-P; do
  npx -y everystate@0.4.2 -config $PWD/$c.cfg $PWD/AccessLockOrder.tla; echo "$c exit $?"
done
```

| Config | Rotation spends | Removals | Order | Result |
|---|---|---|---|---|
| `base-G1`, `base-G2` | a grant | 1, 2 | new | exit 0, 18 and 56 states, no deadlock |
| `base-P1`, `base-P2` | a package | 1, 2 | new | exit 0, 18 and 56 states, no deadlock |
| `M-OldOrder-G`, `M-OldOrder-P` | a grant, a package | 1 | old | exit 11, deadlock |

What the model leaves out: the order of rows inside one table (the code sorts by id, and
`test/access-lock-order.test.ts` checks the two-transaction cases against real Postgres), the advisory keys
(`AccessGrantKey.tla` below). A package's members are read under the package key, so no repeat is needed.

## Grant and package keys (`AccessGrantKey.tla`)

The row order above covers rows a removal already knows. A removal's statement that locks the active refresh rows
sees the rows committed when it started. A refresh row that a writer inserted but has not committed (the successor of
a rotation, or the first family a code exchange creates for a grant) is not in that set. If the writer commits while
the removal waits, a later rotation of the new row holds it and waits for the grant the removal holds, while the
removal's own UPDATE (fresh snapshot) waits for the new row. Two earlier fixes closed the rotation case and a family
that existed when the removal began; a first family created by a code exchange after the removal's re-read still
deadlocked. The fix is one key per grant and per package (`server/access-keys.ts`): every writer that creates,
rotates or ends refresh rows or tokens for a grant takes the person's key (shared), the package keys by id, then the
grant keys by id, as transaction advisory locks, before any row lock. The writers that end all of a person's
access take the person's key exclusive.

The model has three transactions on one grant: the code exchange (inserts the grant's first refresh row `R0`,
publishes it at commit; with the key it also looks at the grant first and makes no family if a removal committed),
a rotation of `R0` (starts once `R0` is published) and a removal that reads a snapshot, locks `R0` if the snapshot had
it, locks the grant, then updates every active refresh row with a fresh snapshot.

```sh
for c in grant-key-base M-NoGrantKey M-NoGrantKey-Safe; do
  npx -y everystate@0.4.2 -config $PWD/$c.cfg $PWD/AccessGrantKey.tla; echo "$c exit $?"
done
```

| Config | Writers take the grant key first | Result |
|---|---|---|
| `grant-key-base` | yes | exit 0, 32 distinct states, no deadlock, no active row left behind the removal |
| `M-NoGrantKey` | no (the earlier protocol: the exchange takes nothing) | exit 11, deadlock: the rotation holds `R0` and waits for `G`; the removal holds `G` and waits for `R0` |
| `M-NoGrantKey-Safe` | no | exit 12, `Safe` violated: the exchange commits after the removal and leaves an active family |

The real-Postgres check is `test/access-grant-key.test.ts`: the real rotation and the real first code exchange are
paused (test hooks) after they insert their new row, the removal must be waiting on an advisory lock holding no row,
and rotating the new row right after must not deadlock; a code exchange after a committed removal makes no family.
