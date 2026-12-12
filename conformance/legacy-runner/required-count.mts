// Usage: node --import tsx required-count.mts <suite-package-dir> <role>...
const [suite, ...roles] = process.argv.slice(2);
const { buildAssessmentPlan } = await import(`${suite}/src/report/plan.ts`);
const plan = buildAssessmentPlan({ roles, artifacts: [] });
const out: Record<string, unknown> = {};
for (const role of roles) {
  const entries = plan.entries.filter((e: any) => e.record.role === role);
  const req = entries.filter((e: any) => !["should", "should-not", "may"].includes(e.record.level));
  const kinds: Record<string, number> = {};
  for (const e of req) kinds[e.kind] = (kinds[e.kind] ?? 0) + 1;
  out[role] = { entries: entries.length, required: req.length, requiredByKind: kinds };
}
console.log(JSON.stringify(out, null, 1));
