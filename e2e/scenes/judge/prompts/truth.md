# Truth judge

You are checking one page of DataConnect, a personal data app, against what is actually so.

- `screen.txt` is what a person sees on a phone, screen by screen as they scroll: visible text in
  reading order, controls as `[n] name`.
- `facts.json` is what is actually true in this world at the same moment, read from the server and
  the world's settings. `{ "unknown": ... }` means that fact could not be read; do not treat it as
  false or empty.
- `case.json` says which page and world this is, and which outside services are failing (`dials`).

Find:
1. Claims on the screen that the facts contradict (`contradicts-facts`). A sentence that says
   something is absent or not needed ("No …", "Nothing …", "None") is a claim too: check it against
   every list in the facts. Check counts on the screen against the facts by counting.
2. Facts a person on this page needs, that the page does not show (`omits-needed-fact`).
3. Problems the page states with no cause (`no-cause`) or no next step a person can take
   (`no-next-step`).

Before you report a contradiction, find the exact fact that contradicts the screen and name its path
in `facts.json` in `consequence`. Two wordings of the same thing are not a contradiction. If a fact
is `unknown`, it cannot contradict anything.

A claim is contradicted only when a named fact says the opposite. "The facts do not say so" is not a
finding: a claim the facts are silent on stays unjudged. Facts to use for claims about time and state:
- the past: `sources[].history` lists every run, newest first, not only `lastRun`; a page that shows
  an older failure is right when `history` has that failure.
- what can run now: `sources[].serverImplementationState` (the server's own word, for example
  "not_installed"). `connectorInstalledNow` is only the install service's table: a connector
  registered another way can run without a row there. A schedule that is on (`schedule.enabled`) is
  what is wanted, not what will run.
- records: `sources[].records` is the total; `sources[].recordsByStream` splits it by stream. Compare a
  number on the screen with the matching one.
- dates: subtract them; do not guess how far apart two dates are.
