# Model of the remote-access folder move

`Move.tla` models two app starts moving one install's remote-access folder across disks, each
able to stop at any step (`socket-home.ts`, `moveLocked`). Check it with the pinned checker:

    npx -y everystate@0.4.2 -deadlock -workers auto Move.tla -config Fixed.cfg   # no error, 372 states
    npx -y everystate@0.4.2 -deadlock -workers auto Move.tla -config Old.cfg     # NoLoss violated

`Fixed.cfg` is the design now in the code: a lock, a stage per start, a verified copy, a publish
into a free destination. `Old.cfg` is the design before: one shared stage name and no lock. Its
counterexample is a start that clears another's stage, publishes nothing, and removes the only whole
copy. The model checks the steps, not the TypeScript; `reachability-socket-home.test.ts` runs two
real processes against the code.
