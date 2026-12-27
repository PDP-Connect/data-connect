// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

// Proves the coupling the production guard in search-semantic.js relies on:
// PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT=1 asserts that a
// supervisor will restart this process after its confirmed fail-stop
// (local-transformer-executor.ts's #failStop -> process.exit(1); see
// openspec/changes/correct-local-collector-ingest-throughput/specs/
// reference-implementation-runtime/spec.md, "Local transformer execution
// SHALL be killable and fenced"). Setting the flag without a real restart
// policy behind it is a false assertion to the runtime guard. Every
// production deployment surface that ships this flag MUST also ship a real
// restart policy for the same service/target, and vice versa — a restart
// policy with no flag would silently leave production on the deterministic
// stub backend (resolveSemanticBackendFromEnv's default-mode fallback) rather
// than fail loudly, which is a product regression this test does not police,
// but the flag-without-restart direction is a lie the runtime guard exists to
// prevent and is what this test proves stays impossible in committed config.

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const RESTART_FLAG = "PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT";

// biome-ignore lint/suspicious/useAwait: localized test assertion preserves its explicit contract.
async function read(relPath: string): Promise<string> {
  return readFile(`${REPO_ROOT}${relPath}`, "utf8");
}

// Assert a REAL restart directive (a YAML key line), not a comment that merely
// mentions `restart:`. Without this, a `# ... restart: unless-stopped ...`
// comment in the block would vacuously satisfy a bare /restart:/ regex even if
// the actual directive were deleted (verified: an Opus gate mutation that
// removed the directive line while leaving the explanatory comment passed the
// old bare-regex assertion). Only lines whose first non-space char is `restart`
// count.
function assertRealRestartPolicy(block: string, label: string): void {
  const hasDirective = block
    .split("\n")
    // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
    .some((line: string) => /^\s*restart:\s*(unless-stopped|on-failure)\b/.test(line));
  assert.ok(
    hasDirective,
    `${label}: expected a real \`restart: unless-stopped|on-failure\` directive line (not a comment)`
  );
}

test("root docker-compose.yml pairs the restart-contract flag with a real restart policy on reference", async () => {
  const compose = await read("docker-compose.yml");

  // Non-vacuous pre-fix reproduction: the flag line must exist at all (this
  // is the change under test — PR #334 shipped the guard with neither the
  // flag nor a restart policy wired into this file).
  assert.match(compose, new RegExp(`${RESTART_FLAG}:\\s*"1"`));

  // The flag must appear inside the `reference` service block, and that same
  // block must declare a real Docker restart policy — `unless-stopped` or
  // `on-failure`, not `no` and not an absent key (Compose's default is `no`,
  // which would NOT restart the container after the guard's process.exit(1)).
  // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
  const referenceBlockMatch = compose.match(/^\s*reference:\n([\s\S]*?)(?=\n {2}\S|\nvolumes:)/m);
  assert.ok(referenceBlockMatch, "could not isolate the reference service block");
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const referenceBlock = referenceBlockMatch[1];
  assert.ok(referenceBlock, "reference service block capture group is empty");

  assert.match(referenceBlock, new RegExp(`${RESTART_FLAG}:\\s*"1"`));
  assertRealRestartPolicy(referenceBlock, "root docker-compose.yml reference");
});

test("deploy/docker/docker-compose.yml (quickstart) Core pairs the restart-contract flag with restart: unless-stopped", async () => {
  const compose = await read("deploy/docker/docker-compose.yml");
  // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
  const referenceBlockMatch = compose.match(/^\s*core:\n([\s\S]*?)(?=\n {2}\S|\nvolumes:)/m);
  assert.ok(referenceBlockMatch, "could not isolate the Core service block");
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const referenceBlock = referenceBlockMatch[1];
  assert.ok(referenceBlock, "reference service block capture group is empty");

  assert.match(referenceBlock, new RegExp(`${RESTART_FLAG}:\\s*"1"`));
  assertRealRestartPolicy(referenceBlock, "deploy/docker/docker-compose.yml Core");
});

test(".env.docker.example documents the restart-contract flag with its rationale", async () => {
  const envExample = await read(".env.docker.example");
  assert.match(envExample, new RegExp(`^${RESTART_FLAG}=1$`, "m"));
  // The comment above it must reference the actual restart policy backing it,
  // not just assert the flag in isolation.
  // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
  assert.match(envExample, /restart: unless-stopped/);
});

test("published Core Dockerfile stage carries the flag used by the quickstart restart policy", async () => {
  const dockerfile = await read("Dockerfile");
  const compose = await read("deploy/docker/docker-compose.yml");

  // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
  const coreStageMatch = dockerfile.match(/FROM browsers AS core\n([\s\S]*)/);
  assert.ok(coreStageMatch, "could not isolate the public Core Dockerfile stage");
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const coreStage = coreStageMatch[1];
  assert.ok(coreStage, "Core stage capture group is empty");

  assert.match(coreStage, new RegExp(`${RESTART_FLAG}=1`));
  // The current Railway console template builds a split console image and
  // does not deploy Core. The supported Core quickstart uses Docker Compose.
  // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
  const serviceMatch = compose.match(/^  core:\n([\s\S]*?)(?=^  \S|^volumes:)/m);
  assert.ok(serviceMatch, "could not isolate the Core quickstart service");
  assertRealRestartPolicy(serviceMatch[1] ?? "", "published Core quickstart");
});

test("Railway split-service reference.Dockerfile bakes the flag only alongside railway.reference.json ON_FAILURE", async () => {
  const referenceDockerfile = await read("deploy/railway/reference.Dockerfile");
  const referenceConfig = await read("deploy/railway/railway.reference.json");

  const hasFlag = new RegExp(`${RESTART_FLAG}=1`).test(referenceDockerfile);
  assert.equal(hasFlag, true, "expected the split-service reference.Dockerfile to assert the restart contract");
  // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
  assert.match(referenceConfig, /"restartPolicyType":\s*"ON_FAILURE"/);
  // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
  assert.match(referenceConfig, /"restartPolicyMaxRetries":\s*[1-9]/);
});

test("root Dockerfile plain reference/reference-browser stages do NOT bake the restart-contract flag", async () => {
  // These stages are consumed by docker-compose.yml (root) and
  // deploy/docker/docker-compose.yml, whose `restart:` policy is a compose-
  // layer choice, not an image-layer constant — an operator can run either
  // image with `docker run` and no restart policy at all. Baking the flag
  // into the image itself would make it lie in that path. The flag belongs
  // at the compose layer (see the docker-compose.yml tests above), and the
  // guard in search-semantic.js is what catches an operator who runs the
  // bare image without a supervisor.
  const dockerfile = await read("Dockerfile");
  // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
  const referenceStageMatch = dockerfile.match(/FROM base AS reference\n([\s\S]*?)(?=\nFROM )/);
  // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
  const referenceBrowserStageMatch = dockerfile.match(/FROM browsers AS reference-browser\n([\s\S]*?)(?=\nFROM )/);
  assert.ok(referenceStageMatch);
  assert.ok(referenceBrowserStageMatch);
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const referenceStage = referenceStageMatch[1];
  // biome-ignore lint/style/useDestructuring: localized test assertion preserves its explicit contract.
  const referenceBrowserStage = referenceBrowserStageMatch[1];
  assert.ok(referenceStage, "reference stage capture group is empty");
  assert.ok(referenceBrowserStage, "reference-browser stage capture group is empty");

  assert.doesNotMatch(referenceStage, new RegExp(`${RESTART_FLAG}=1`));
  assert.doesNotMatch(referenceBrowserStage, new RegExp(`${RESTART_FLAG}=1`));
});

test("Fly.io keeps the server's data folder on a volume and its machine on, in both launch paths", async () => {
  const flyToml = await read("deploy/flyio/fly.toml");
  assert.match(flyToml, /\[mounts\]\n\s*source = "pdpp_data"\n\s*destination = "\/var\/lib\/pdpp"/);
  assert.match(flyToml, /auto_stop_machines = "off"/);

  const guide = await read("deploy/flyio/README.md");
  const launches = guide.match(/^fly launch \\\n(?:.*\\\n)*.*$/gm) ?? [];
  const fromImage = launches.find((command) => command.includes("--image "));
  assert.ok(fromImage, "the guide launches the published image");
  assert.match(fromImage, /--volume pdpp_data:\/var\/lib\/pdpp /);
  assert.match(fromImage, /--auto-stop off /);
  for (const command of launches) {
    // A volume belongs to one machine; a second one would start with an empty folder.
    assert.match(command, /--ha=false /);
  }
});

test("Fly.io Core deploy has no explicit restart override that would contradict the baked flag", async () => {
  const flyToml = await read("deploy/flyio/fly.toml");
  // fly.toml intentionally carries no [[restart]] block, so Fly's platform
  // default (restart on machine exit) applies. If a future edit adds an
  // explicit [[restart]] block with policy = "no", that would falsify the
  // flag baked into the Core Dockerfile stage this app builds.
  // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
  assert.match(flyToml, /target = "core"/);
  // biome-ignore lint/performance/useTopLevelRegex: localized test assertion preserves its explicit contract.
  assert.doesNotMatch(flyToml, /policy\s*=\s*"no"/);
});
