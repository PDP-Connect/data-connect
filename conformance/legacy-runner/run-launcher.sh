#!/usr/bin/env bash
# Stand-in for `pdpp-conformance run --launcher <kit>/launch --target <kit>/target.json` (migration block B1), which
# the suite does not have yet. It does only what the contract gives the suite to do around a thin kit:
#   1. builds the fixture (stand-in for suite-built fixtures, block B10): ./fixtures here;
#   2. runs `launch up --state --fixtures`, then `launch env`;
#   3. writes the suite's current generic HTTP-target config from target.json, answers.json and the launcher output
#      (config only; target.ts adds URLs and credentials, nothing that returns an observation);
#   4. runs the suite's current CLI (assessment, evidence pack) and `launch down` on every exit path;
#   5. runs the suite's admissions check and the scoreboard (scoreboard.py).
#
# Called by conformance/run.sh after it verifies the input checkouts.
set -euo pipefail
shim=$(cd "$(dirname "$0")" && pwd)
kit=$(cd "$shim/.." && pwd)
suite=$(cd "${1:?}" && pwd)
out=${2:?}
kit_commit=${3:?}
state=$out/state
suite_root=$(cd "$suite/../.." && pwd -P)
tsx=$(cd "$suite" && node --no-global-search-paths -p "require.resolve('tsx')") ||
  { echo "No tsx in the suite install" >&2; exit 64; }
[[ "$tsx" == "$suite_root/node_modules/"* || "$tsx" == "$suite/node_modules/"* ]] ||
  { echo "tsx resolves outside the suite dependency directories" >&2; exit 64; }
log() { printf '%s shim: %s\n' "$(date -u +%FT%TZ)" "$*" | tee -a "$out/shim.log" >&2; }

down() { "$kit/launch" down --state "$state" > "$out/launch-down.json" 2>> "$out/launch.log" || true; }
cleanup() { down; rm -f -- "$out/target-run.json"; }
trap cleanup EXIT

log "launch up"
"$kit/launch" up --state "$state" --fixtures "$shim/fixtures" > "$out/launch-up.json" 2>> "$out/launch.log" || { log "launch up failed (launch.log)"; exit 70; }
private_env=$("$kit/launch" env --state "$state" 2>> "$out/launch.log")

log "writing the per-run target config"
python3 -I - "$kit" "$out" "$shim/fixtures" "$kit_commit" 3<<<"$private_env" <<'PY'
import json, os, sys
kit, out, fixtures, kit_commit = sys.argv[1:]
target = json.load(open(os.path.join(kit, "target.json")))
answers = json.load(open(os.path.join(kit, "answers.json")))
up = json.load(open(os.path.join(out, "launch-up.json")))
env = json.load(os.fdopen(3))
build = up["deployment"]["build"]
if build != kit_commit:
    sys.exit("Launcher checkout differs from the verified kit commit")
urls = up["env"]
def ans(key):
    v = answers.get(key)
    return v.get("value") if isinstance(v, dict) else None
manifest = json.load(open(os.path.join(fixtures, "manifest.json")))
streams = []
for s in manifest["streams"]:
    path = os.path.join(fixtures, "records", s["name"] + ".ndjson")
    count = sum(1 for line in open(path) if line.strip()) if os.path.exists(path) else 0
    entry = {"name": s["name"], "fields": list(s["schema"]["properties"]), "primaryKey": s["primary_key"],
             "semantics": s["semantics"], "recordCount": count}
    if s.get("cursor_field"): entry["cursorField"] = s["cursor_field"]
    if s.get("consent_time_field"): entry["consentTimeField"] = s["consent_time_field"]
    streams.append(entry)
flags = answers.get("capability-flags", {}).get("value", {})
config = {
    "kitCommit": kit_commit,
    "targetId": target["targetId"],
    "targetVersion": "data-connect@" + (up["deployment"].get("build") or "unknown"),
    "baseUrl": urls["RS_URL"],
    "roles": target["roles"],
    "capabilities": {
        "separatedDeployment": bool(flags.get("separatedDeployment")),
        "ownerTokens": bool(flags.get("ownerTokens")),
        "selfExport": bool(flags.get("selfExport")),
        "incrementalSync": bool(flags.get("incrementalSync")),
        "views": bool(flags.get("views")),
        "singleUseGrants": bool(flags.get("singleUseGrants")),
        "refreshTokens": bool(ans("capability:refresh-tokens")),
        "blobs": bool(flags.get("blobs")),
    },
    "streams": streams,
    "ownerToken": env["OWNER_TOKEN"],
    "authorizationServerUrl": urls["AS_URL"],
    "ownerReadParams": {"connector_id": env["CONNECTOR_ID"]},
    "kit": {"parameters": json.load(open(os.path.join(kit, "parameters.json"))), "secrets": env,
            "bases": {"as": urls["AS_URL"], "rs": urls["RS_URL"]}, "multiInstance": bool(ans("capability:multi-instance"))},
}
umask = os.umask(0o077)
json.dump(config, open(os.path.join(out, "target-run.json"), "w"), indent=1)
os.umask(umask)
caps = {k.split(":", 1)[1]: v.get("value") for k, v in answers.items() if k.startswith("capability:") and isinstance(v, dict)}
init = {"roles": target["roles"], "topology": None, "deployment": ans("deployment"), "separateAccountService": False,
        "hostedAppService": False, "capabilities": caps}
json.dump(init, open(os.path.join(out, "init-answers.json"), "w"), indent=1)
PY
unset private_env

log "worksheets from answers.json (suite init)"
mkdir -p "$out/worksheets"
(cd "$out/worksheets" && node --import "$tsx" "$suite/src/cli.ts" init --answers "$out/init-answers.json" > "$out/init.log" 2>&1) || { log "init failed (init.log)"; exit 70; }

log "suite run"
rc=0
(
  cd "$suite"
  DC_SHIM_SUITE=$suite DC_SHIM_CONFIG=$out/target-run.json nice -n 19 ionice -c3 node --import "$tsx" src/cli.ts \
    --target "$shim/target.mts" --pics "$out/worksheets/pics.yaml" \
    --json "$out/report.json" --markdown "$out/report.md" --requirements-json "$out/requirements.json" \
    --assessment-json "$out/assessment.json" --assessment-markdown "$out/assessment.md" \
    --evidence-pack "$out/evidence" > "$out/suite.stdout" 2> "$out/suite.stderr"
) || rc=$?
log "suite exit $rc"
printf '%s\n' "$rc" > "$out/suite.exit"
cleanup
trap - EXIT

if [[ -f "$out/assessment.json" ]]; then
  python3 -I - "$out" <<'PY'
import json, os, sys
out = sys.argv[1]
a = json.load(open(os.path.join(out, "assessment.json")))
intake = {"roles": ["authorization-server", "resource-server"], "specificationVersion": a["spec"]["revision"],
          "reportSubjectId": a["subject"]["id"], "reportSubjectVersion": a["subject"]["version"],
          "suiteRevision": a["suite"]["revision"]}
json.dump(intake, open(os.path.join(out, "intake.json"), "w"), indent=1)
PY
  (cd "$suite" && node --import "$tsx" src/cli.ts admissions --report "$out/assessment.json" --intake "$out/intake.json" > "$out/admissions.json" 2> "$out/admissions.stderr") || log "admissions exit $?"
  (cd "$suite" && node --import "$tsx" "$shim/required-count.mts" "$suite" authorization-server resource-server client > "$out/required.json")
  python3 -I "$shim/scoreboard.py" "$out" | tee "$out/scoreboard.txt"
fi
exit "$rc"
