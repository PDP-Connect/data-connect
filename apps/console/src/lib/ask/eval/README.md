# Ask evaluation (slice A0)

What later Ask slices are scored by. No UI and no AI here. Source names appear only in fixtures.

**Expected conversation** (`turn-format.ts`): `{ id, category, person, now, turns }`. A turn is
- `user`: `say` (words typed), `action` (search | about-selection | which-one | new-subject | not-about-records,
  with `words` that must be covered and `want`), `ticks` (record handles the AI must tick), `pattern` (the
  app-written sentence kind plus its numbers and handles), `chip` (none | set), optional `coverage` and `field`.
- `pick`: the person taps a candidate after "Which one?".
- `lifecycle`: sign-out, different-person, ask-removed, source-removed, expiry, with what must be cleared.
A handle is `<connection id>/<stream>:<record id>`. `validateConversations` returns `{ path, code }` only.

**Recording** (`scorer.ts`): per turn, what the AI chose and what the app made of it. `scoreRecording` scores
action, records, referent, coverage, totals, refusals and lifecycle on their own. `applyBars` holds the DESIGN §8
bars (a missing input is "not-provided", never a pass). `oracle.ts` is the perfect recording and ten wrong ones.

**Dev set** (`dev-set/`, 40 conversations, invented people Pat and Quinn in `world/`): public, for building.

**Held-out set**: sealed, never in this repository, and no test may mention its content.
`ASK_HELD_OUT_DIR` names a directory of `*.json` files (a conversation or an array each) in the same format.
Nothing else is read. Absent: "held-out: not provided", non-passing; with `ASK_HELD_OUT_REQUIRED=1` (CI), a failure.
Set but unreadable or invalid: a failure everywhere. Errors carry file names and codes, never contents.
Sealed fixture path: the directory held by whoever owns the set; mount it and export `ASK_HELD_OUT_DIR`.

**Failing first** (`ratchet.ts`): the dev-set suite needs `../app-half.ts` (`runConversation`), which does not
exist, so it must fail now. While `DEV_SET_EXPECTED_TO_FAIL` is true, CI is green only if it fails. The slice
that builds the app half sets it to false in the same change and must then score 100% on the dev set.

Run: `npm run test:files --workspace=apps/console -- "src/lib/ask/**/*.test.ts"`
