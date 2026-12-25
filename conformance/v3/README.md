# DataConnect conformance kit (contract 3)

What the PDPP conformance suite needs to measure DataConnect's authorization server and resource server: a
declaration, the parameters with routes, identities, one client and the owner's sign-in and consent pages, and a
launcher that boots a throwaway server. The suite sends every request itself and decides every result.

| File | Holds |
| --- | --- |
| `declaration.json` | roles, topology, the 21 capability answers each with the source line that shows it, and what is not offered |
| `parameters.base.json` plus `parts/*.json` | pins, listeners (`AS`, `RS`), addresses, identities, the client, routes, owner pages, build list |
| `launch` | verbs `prepare`, `up`, `down`, `release`, `fault`, `clock`; one SQLite store per suite instance, reused on start-again |
| `hooks/declaration-retrieval.mjs` | the retrieval traces for connector downloads (`fault declaration-fetch`), from the product's own installer and a registry it starts; the suite judges them |

## Run

From a checkout of `PDP-Connect/pdpp` at the commit in `parameters.base.json` plus `parts/*.json` `subject.pins.suite`, with
`pnpm install --frozen-lockfile --filter @pdpp/conformance-suite...` done, and this repository installed:

```sh
product=/path/to/data-connect
product_sha=$(git -C "$product" rev-parse HEAD)
cd packages/conformance-suite
node --import tsx src/run/main.ts run --product "$product/conformance/v3" \
  --pin "product=$product_sha" --executor suite --out /new/empty/dir
```

The parameter file records the kit's integration baseline. For an actual run, pass the exact source commit with
`--pin product=...`; `prepare` reports it on its last stdout line as `{"built":{"product":"…"}}`. The launcher
refuses changed tracked or untracked product files (kit-only edits are allowed). It starts one process with two
loopback listeners, and writes the credentials file only after both discovery endpoints answer. Start-again uses the
same private SQLite state directory; a new suite instance gets a different one. A per-instance file lock is held by
both launcher and server to prevent duplicate writers and to recover a stale receipt after both have stopped.
Cleanup and `down` use the recorded process start identity and a Linux pidfd, not a bare PID. Use a Linux host with
`flock` and pidfd-capable Python, and use the suite's process-group cleanup after a forced kill.

## Known limits of this kit

- `clock --advance N` and `--set-back N` stop the server and start it again on the same store with its clock moved, using
  `libfaketime`. A host without that library answers "not offered", and the tests that move the clock do not run. The
  move applies to this throwaway server only.
- Access tokens and one-time accesses can be given a short life at start (`lifetimes.accessToken`). A grant ends
  at the time the owner picks on the review; there is no other grant lifetime setting.
- DataConnect declares that it detects no restore (`detectedRestorePaths: []`). The suite then treats the rules about a
  detected restore as not applicable. The rules that ask for a statement of that limit still apply.
- DataConnect issues one kind of owner token, for the whole account. Tests that need an owner token for one stream or one
  source do not run.
- No separate approver, owner language choice or change of eligibility alone is offered (`notOffered` in `declaration.json`).
- `declarationSubmit` sends the product's own name for each suite source, from `sourceAliases`.
- `blobUpload` sends the suite's exact bytes to `POST /v1/blobs` with the owner's token.
- Each source in `declaration.json` names the code that shows the answer by words of one line. When that code goes, the
  run says so; a line that only moves needs no change.

## Measuring in CI

The measurement and offline-join tools are separately pinned in `conformance/suite-pins.sh`.
CI measures the checked-out revision using `--pin product=<checkout SHA>`; the launcher reports the same commit in `prepare`.
Eight disposable groups are joined only when every planned slice has a complete receipt and confirmed cleanup.
The public artifact is the suite's assessment, not server logs, and a complete measurement does not mean that every record passed.

CI compares the joined public assessment to `conformance/scripts/assessment-baseline.json`. A lost pass, new fail, new error or dropped fail is red. Other worsened or missing records are listed for review. The compact file keeps pass/fail/error as individual rows, plus only role and ID indexes for other verdicts so disappeared records remain visible. The full public JSON and Markdown are still the published evidence.

To record or refresh the baseline, download `dataconnect-conformance-assessment` from one trusted, complete run at the intended pins. Check the suite revision, Core text, run date, verdicts and evidence gaps. Generate the compact baseline from the JSON and commit it alongside the matching suite-generated public JSON and Markdown.

```sh
mkdir -p conformance/reports
node conformance/scripts/compare-result.mjs --record /path/to/extracted/assessment.json --out assessment-baseline.next.json
# Review the compact diff before replacing the committed baseline.
mv assessment-baseline.next.json conformance/scripts/assessment-baseline.json
cp /path/to/extracted/assessment.json conformance/reports/assessment.json
cp /path/to/extracted/assessment.md conformance/reports/assessment.md
```

**First publication:** older artifacts had JSON only. Use the next complete run that uploads both files, not a hand-written Markdown summary, and remove the first-publication note from the repository README when committing the pair.

The workflow uploads the joined assessment before running the gate, so a complete measurement can supply the artifact even when the old baseline is missing or incompatible. Do not refresh to suppress an unexplained regression. A targeted re-measurement of regressions is a follow-up; this workflow uses the joined verdict directly.

## Statements and signing

A rule that no test can observe has a statement in `conformance/statements/slots`; a feature that DataConnect does not have is stated in `conformance/statements/declarations`. The statements are about the code of one commit, so read them again when the cited code changes.

1. Name the commit to measure: from the suite checkout, `cli.ts pins --product <this repo>/conformance/v3 --pin product=<commit> --out subject-pins.json`.
2. Sign: `PDPP_SUITE_DIR=<suite checkout> conformance/sign-statements.sh`. It shows every statement before it signs. Hold back a statement that is not true in every case: set its `_slot.status` to `held` and say why in `reason`. A statement about words that
   the product shows has status `reading` and names the digests of the captured words in `readings`; when the words
   change, read them again and update both. A statement for a rule that only a test can decide has status `not-used`.
3. Commit the signed copies and dispatch the workflow on the measured commit with `statements_ref` set to the commit that holds them.

A signature is valid only for the commit it names. Pull request and weekly runs measure without signatures, and the result then shows those rules as not run.

## When the suite moves on

`.github/workflows/follow-conformance-suite.yml` opens a pull request with the new suite commit each week that there is one. Its comparison lists what changed against the old baseline and stays red. Fix the gaps or explain them, then record the new baseline in that pull request.
