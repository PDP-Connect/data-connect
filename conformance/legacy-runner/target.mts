// Stand-in for the suite's target.json loader (migration block B1), used only until the suite reads a thin kit itself.
// It turns the per-run config the runner wrote (from the kit's target.json and the launcher's env output) into the
// suite's existing generic HTTP target. Config only: every member set here is a URL, a credential, or a query
// parameter. Nothing returns an observation; every request and every judgement stays the suite's.
//
// Env: DC_SHIM_SUITE (the suite package dir), DC_SHIM_CONFIG (the per-run JSON).
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const suite = process.env.DC_SHIM_SUITE;
const configPath = process.env.DC_SHIM_CONFIG;
if (!(suite && configPath)) {
  throw new Error("DC_SHIM_SUITE and DC_SHIM_CONFIG are required");
}
const { httpTargetFromConfig } = await import(`${suite}/src/targets/http-target.ts`);

export default function target() {
  const config = JSON.parse(readFileSync(configPath as string, "utf8"));
  const { kitCommit, authorizationServerUrl, ownerReadParams, ...http } = config;
  const head = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: new URL("../..", import.meta.url),
    encoding: "utf8",
  }).trim();
  if (kitCommit !== head) {
    throw new Error("The target configuration does not match the DataConnect kit commit.");
  }
  const adapter = httpTargetFromConfig(http);
  return Object.assign(adapter, {
    authorizationServerUrl,
    ownerReadParams,
  });
}
