# Ask evaluation

This is an offline, deterministic development score for Ask's **answers about invented records**. It runs its real harness and the repository's actual MCP tool definitions against two synthetic people. It does not alter the shipped harness. The 33 applicable public conversations are listed in the development set; seven old UI/lifecycle/window cases are excluded with explicit reasons in `cases.ts`.

Run from the repository root:

```sh
pnpm --dir apps/console test:files src/lib/ask/eval/score.test.ts src/lib/ask/eval/manual-model.test.ts
```

The scripted model returns known good tool plans and answers; the record service derives responses from the synthetic person's fixture, not expected answer strings. Recordings contain user turn, actual completed tool results (structured and the text given to the model), tool errors/clipping, final text, completion and step count; no hidden reasoning. An observed record ID is not inferred merely from a tool's argument. The tests mutate recordings to isolate failures.

Five conversation-level numbers are reported as pass/applicable count:

- **Records:** required records actually returned; nothing opened that was not asked for (a search may bring more); no records of the other person, read or named; no non-read tools or duplicated successful calls. An empty answer to a question that needs no record is not counted.
- **Facts:** required amounts, titles, counts, dates and title/amount associations (same sentence or line), and no other record in the list. A case without facts to state is not counted.
- **Nothing invented:** untraced numeric/date claims and explicit invented detail tokens in the synthetic vocabulary. Derived expected totals/counts are allowed. A conversation with an empty or missing answer is not counted, unless another answer in it invents something, so read `N` here together with **Finished**: a short "I don't know" invents nothing and passes.
- **Refusal or clarification:** correct kind of negative reply, a clarifying question listing candidates, coverage wording, or no inappropriate refusal. Also split into cases expecting a refusal/clarification versus answers.
- **Finished:** answered with nonempty text, within the step cap, no unrecovered tool errors.

An empty or missing answer fails **Facts** (where there are facts to state), **Refusal or clarification** and **Finished**. A cut-off answer fails **Finished**; its other numbers judge the text that did arrive. These are intentionally deterministic tests over the fixture contract, not judgments of arbitrary paraphrases. A fact claim can still be wrong in ways regexes cannot detect; the scores are not proof of factual accuracy beyond the encoded facts. Unrelated numbers appearing in tool response metadata may weaken a numeric-provenance flag; review those recordings when assessing a regression. Never average scores: a gain in facts does not excuse regression in record selection or invention.

## Optional real-model run

Only when you choose to run an explicitly configured chat-completions endpoint. The evaluation sends only invented record worlds. It doesn't select or call a service by itself. Supply a base URL ending in /v1, model name, optional API key, optional temperature (default 0), repeats (default 1).

```sh
ASK_EVAL_BASE_URL=http://127.0.0.1:8000/v1 ASK_EVAL_MODEL=your-local-model \
  TSX_TSCONFIG_PATH=apps/console/tsconfig.json node --import tsx apps/console/src/lib/ask/eval/manual.ts
```

The script prints per-run scores and case tables, writes JSON (scores, and for the development set every answer and tool result) to git-ignored `reports/ask-eval/`, and reports per-dimension pass-all/pass-any across repeated runs. It does not log the key, errors' raw response text or model reasoning. The endpoint is the operator's choice; no real model is part of normal tests.

An optional directory **outside this repository** in `ASK_HELD_OUT_DIR` can supply JSON conversation cases using the same invented-world format. Unset means **held-out: not provided**, not passed; invalid files produce filename/code errors only. Held-out results are reported separately and no held-out cases are written into the repository. Set `ASK_HELD_OUT_REQUIRED=1` to fail absence for a deliberately configured evaluation.

The score does not measure the browser's local model, latency, the interface, security authorization, lifecycle, or human preference. Use the same cases and model controls before and after a change.
