# Model of the remote-access folder move

`Move.tla` models two app starts moving one install's remote-access folder across disks, each able
to stop at any step (`socket-home.ts`, `moveLocked`). Check it with the pinned checker:

    npx -y everystate@0.4.2 -deadlock -workers auto Move.tla -config Fixed.cfg      # no error, 483 states
    npx -y everystate@0.4.2 -deadlock -workers auto Move.tla -config Takeover.cfg   # MutualExclusion violated
    npx -y everystate@0.4.2 -deadlock -workers auto Move.tla -config Old.cfg        # NoLoss violated

Run it from this folder, or give the checker absolute paths.

`Fixed.cfg` is the design now in the code: the earlier folder is renamed into a custody folder first (`Take`), the copy is made from it, the home is recorded, and only then is the custody folder removed (`RemovedAfterRecord`); a move that stopped is resumed from custody, never renamed back. It uses an exclusive lock (an SQLite `BEGIN EXCLUSIVE` on a lock
file) that the system frees when its holder stops, a stage per start, a verified copy, and a publish
into a destination checked free under the lock. A crash releases the lock, so no start ever removes
another's lock, and the model needs no stale-lock rule.

`Takeover.cfg` is the design before that: a lock file whose holder stopped stays behind, and a start
that saw it as stale later removes the lock file by name. By then another start may have taken over
and made its own live lock, which is the one removed. The counterexample has two starts holding the
move at once.

`Old.cfg` is the first design (with the custody steps kept, so it still shows the same failure): one shared stage name and no lock. Its counterexample is a start that
clears another's stage, publishes nothing, and removes the only whole copy.

The model checks the steps, not the TypeScript; `reachability-socket-home.test.ts` runs real
processes against the code, including starts killed while they hold the lock.

What the model does not cover (the rows of the PR's state table it leaves to the tests):

- The proof a restart needs before it adopts a published copy (the marker's published device, inode and digest, the
  custody device and inode, and that the copy still covers custody). The model has one published copy and takes it as
  proved; a copy that is not proved is a refusal that changes nothing, which is a state with no transition here.
- Cleanup's identity check before each chmod and removal (the custody path is still the folder that was renamed).
- A folder made again at the earlier path, a folder or link at the new home, two custody folders, and a rename that
  fails: all are refusals or conflicts that change nothing.
- The record and the removal are one hold of the lock here; in the code they are a second hold by the same start.
  Another start between them reads the published state, which `Read` covers.
