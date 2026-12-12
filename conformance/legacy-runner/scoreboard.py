# Usage: python3 -I scoreboard.py <run out dir>
# Reads the suite's own outputs (assessment.json, admissions.json, required.json) and prints, per role, the admissions
# count: required (the suite's plan), satisfied (own passes), and every other standing the admissions check reports;
# then verdict counts and the reasons of every required record that is not satisfied, grouped by reason code.
import collections, json, os, sys

out = sys.argv[1]
a = json.load(open(os.path.join(out, "assessment.json")))
adm = json.load(open(os.path.join(out, "admissions.json")))
req = json.load(open(os.path.join(out, "required.json")))
summary = {}
for role in adm.get("roles", []):
    name = role["role"]
    missing, pending = [], []
    for b in role["registered"]["blockers"]:
        if b["item"] == "6a" and "absent or does not pass" in b["reason"]:
            missing = list(b["requirementIds"])
        elif b["item"] == "6a" and b["reason"].startswith("Pending"):
            pending = list(b["requirementIds"])
    other = role.get("otherPartyRecords", [])
    excluded = role.get("excluded", {}).get("count", 0)
    required = req[name]["required"]
    own = required - len(missing) - len(pending) - len(other) - excluded
    summary[name] = {"required": required, "satisfied": own, "missing": len(missing), "pendingStatements": len(pending),
                     "otherParty": len(other), "excluded": excluded, "registeredEligible": role["registered"]["eligible"],
                     "missingIds": missing}
rows = [r for r in a["records"] if r["record"]["role"] in summary]
for name, s in summary.items():
    level = lambda r: r["record"]["level"] not in ("should", "should-not", "may")
    mine = [r for r in rows if r["record"]["role"] == name and level(r)]
    s["verdicts"] = dict(collections.Counter(r.get("verdict", r["state"]) for r in mine))
    reasons = collections.Counter()
    byid = {r["record"]["id"]: r for r in mine}
    for rid in s["missingIds"]:
        r = byid.get(rid)
        if not r:
            reasons["(no record row)"] += 1
            continue
        codes = sorted({(q.get("code") or "none").split(":")[0] + (":" + q["code"].split(":", 1)[1].split("/")[0] if q.get("code") and ":" in q["code"] else "") for q in r.get("reasons", [])}) or [r.get("verdict", r["state"])]
        reasons[" + ".join(codes)] += 1
    s["missingByReason"] = dict(reasons.most_common())
json.dump(summary, open(os.path.join(out, "scoreboard.json"), "w"), indent=1)
for name, s in summary.items():
    print(f"{name}: required {s['required']}, satisfied {s['satisfied']}, missing {s['missing']}, pending statements {s['pendingStatements']}, other party {s['otherParty']}, excluded {s['excluded']}, registered eligible {s['registeredEligible']}")
    print(f"  verdicts (required records): {s['verdicts']}")
    for k, v in list(s["missingByReason"].items())[:25]:
        print(f"  missing {v:4d}  {k}")
c = req.get("client")
if c:
    print(f"client: required {c['required']} (plan only; not measured in this run)")
