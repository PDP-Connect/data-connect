# Scan allowlists

Files that still break a console source rule, one folder per rule and one file per area:
`<rule>/<area>.txt`, one repo-relative path per line, `#` for comments.

- The rules are `../scan-rules/<rule>.rule.ts`; their tests are `../scan-rules/<rule>.test.ts`;
  the helper is `apps/console/src/lib/source-scan.ts`; `apps/console/GRAMMAR.md` names each rule's home.
- A file fixed in a sweep loses its line. A stale line (the file is fixed or gone) is not a test failure:
  `node apps/console/scripts/seed-scan-allowlists.ts --write [<rule>...]` removes it, and only ever removes.
- Never add a line. New code uses the home. A list is written once, when its rule is added, by
  `node apps/console/scripts/seed-scan-allowlists.ts <rule>`.
- Areas are folders (`AREA_PREFIXES` in the helper), so the workers sweeping two areas never edit the same file.
- `../scan-rules/allowlists-empty.test.ts` fails on any remaining line once `ENFORCE` is on, except in rules that
  declare `ratchet: "shrink-only"`.
- The five `page-*` lists are layout lists of that kind: each line is `<path> <count>`; a count goes down, never up;
  a new file or a new break in a listed file fails. A pull request that rewrites a listed file removes it from all
  five lists (`--write`).
