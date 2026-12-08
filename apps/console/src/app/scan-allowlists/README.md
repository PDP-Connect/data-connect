# Scan allowlists

Files that still break a console source rule, one folder per rule and one file per area:
`<rule>/<area>.txt`, one repo-relative path per line, `#` for comments.

- The rules are `../scan-rules/<rule>.rule.ts`; their tests are `../scan-rules/<rule>.test.ts`;
  the helper is `apps/console/src/lib/source-scan.ts`; `apps/console/GRAMMAR.md` names each rule's home.
- A file fixed in a sweep must lose its line (the rule's test fails on a stale line).
- Never add a line. New code uses the home. A list is written once, when its rule is added, by
  `node apps/console/scripts/seed-scan-allowlists.ts <rule>`.
- Areas are folders (`AREA_PREFIXES` in the helper), so the workers sweeping two areas never edit the same file.
- `../scan-rules/allowlists-empty.test.ts` fails on any remaining line once `ENFORCE` is on.
