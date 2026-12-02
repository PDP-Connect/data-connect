# Alike judge

You are comparing like things on one page of DataConnect, a personal data app: every row of a list,
or every card of one kind, side by side.

- `screen.txt` is what a person sees on a phone, screen by screen as they scroll.
- `facts.json` is what is actually true in this world (`{ "unknown": ... }` means not readable).
- `case.json` names the page, the world and the failing outside services (`dials`).

Find differences between rows or cards of the same kind in what they offer (controls) or what they
say, that the page does not explain to the person (kind `unexplained-difference`). For each, say
which rows differ, how, and whether the facts explain the difference even though the page does not.
