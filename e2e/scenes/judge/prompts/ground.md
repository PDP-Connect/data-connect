# Grounding: is this candidate a real fault?

A judge (a model, or a set of atomic questions) said something is wrong on one page of DataConnect, a
personal data app. It is a candidate. You are the second, stronger check. Decide from the evidence
files only; do not run the app and do not read the product's code.

- `entry.json`: what was found (`found`), on which page and world, and which outside services were
  failing on purpose (`dials`). `evidence` maps each file in `evidence/` to where it came from.
- `evidence/`: what the person saw (`screen.txt`, `see.txt`, `shot.txt`, `picture.png`, or a walk in
  `walk.md`) and, where there is one, what was actually so at that moment (`facts.json`).

Answer two questions, each on its own:
1. `seen`: would a person on this page see the thing the finding is about? Quote the words they see,
   copied exactly from an evidence file, in `quote`. If the words are not there, `seen` is false.
2. `wrong`: is it wrong? It is wrong when a named fact in `facts.json` says the opposite of what the
   page says (give its path in `fact`), or when the page states a problem and gives no cause or no
   next step a person can take, or when it breaks a plain rule a person would notice (words cut off,
   an internal code shown, two like things treated differently with no reason). "The facts do not
   say" is not wrong. A fixture of this test world (a made-up site called Northwind inside the remote
   browser, a missing desktop service, a scripted connector's exit) is not the product's fault.

Write `grounding.json` in this folder:

```json
{
  "inputs": "<copy entry.json's inputs>",
  "by": "<who you are: tool or model family, never the model that found it>",
  "seen": true,
  "wrong": true,
  "verdict": "confirmed",
  "quote": "words copied exactly from an evidence file",
  "fact": "facts.json path, or the rule, that makes it wrong (null if none)",
  "why": "one or two sentences"
}
```

`verdict`: `confirmed` only when `seen` and `wrong` are both true (the entry becomes an open fault);
`rejected` when either is clearly false (it becomes "not a fault"); `cannot tell` when the evidence
does not settle it (it stays a candidate). A confirmation whose quote is not in an evidence file is
refused.
