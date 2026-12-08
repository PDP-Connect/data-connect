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
`test/access-lock-order.test.ts` checks the two-transaction cases against real Postgres), the family advisory
lock (`AccessFamilyLock.tla` below), and the repeat when a grant joins a package between the unlocked read and the
package lock (the repeat starts a new transaction from an empty lock set).

## Family lock and successor publication (`AccessFamilyLock.tla`)

The row order above covers rows a removal already knows. A removal's statement that locks the active refresh rows
sees the rows committed when it started. If it then waits for a rotation, that rotation's successor row is not in
its set. A later rotation of the successor holds the successor and waits for the grant the removal holds, while the
removal's own UPDATE (fresh snapshot) waits for the successor. The fix: rotation takes its family's advisory lock
first and holds it to commit, and every cascade takes the advisory locks of all families bound to its grants and
packages, in key order, before it reads any refresh row (step 0 of `lockAccessRows`). A family that appears after
that makes the cascade start over.

The model has three transactions: rotation A (of `R0`, publishes `R1` at commit), rotation B (of `R1`, starts once `R1`
exists) and one removal that reads a snapshot, then locks `R0`, `R1` if its snapshot had it, the grant, and finally
updates every active refresh row with a fresh snapshot.

```sh
for c in family-base M-NoFamilyLock; do
  npx -y everystate@0.4.2 -config $PWD/$c.cfg $PWD/AccessFamilyLock.tla; echo "$c exit $?"
done
```

| Config | Removal takes the family lock first | Result |
|---|---|---|
| `family-base` | yes | exit 0, 41 distinct states, no deadlock |
| `M-NoFamilyLock` | no | exit 11, deadlock: B holds `R1` and waits for `G`; the removal holds `G` and waits for `R1` |

The real-Postgres check is `test/access-family-lock.test.ts`: the real rotation is paused (test hook) after it inserts
the successor, the removal must be waiting on an advisory lock, and rotating the successor right after must not deadlock.
