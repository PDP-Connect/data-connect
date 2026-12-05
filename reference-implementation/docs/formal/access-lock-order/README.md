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
lock (it only orders rotations), and the repeat when a grant joins a package between the unlocked read and the
package lock (the repeat starts a new transaction from an empty lock set).
