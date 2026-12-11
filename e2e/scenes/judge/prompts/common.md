## What to write

Write `findings.json` in this folder:

```json
{ "findings": [
  { "page": "/settings/packages",
    "world": "one-of-each-kind",
    "dials": "catalogue=ok",
    "visible": "the words on the screen, quoted exactly",
    "did": "what the person did or was about to do there",
    "consequence": "what goes wrong for them because of it",
    "kind": "one of: contradicts-facts | omits-needed-fact | no-cause | no-next-step | unexplained-difference | hesitation | wrong-turn | misled | other",
    "element": "the row, card, sentence or control it is about",
    "severity": "high | medium | low",
    "evidence": "the file in this folder that shows it" } ] }
```

"No finding" is a correct answer: write `{ "findings": [] }` when nothing qualifies. Report only
what the files show. Quote the screen exactly. Do not guess at causes inside the product.
