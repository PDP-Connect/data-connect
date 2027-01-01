const TOP_LEVEL_REGEX_1 = /NEKO_USERNAME:\s*\$\{NEKO_USERNAME:-user\}/;
const TOP_LEVEL_REGEX_2 = /network_mode:\s*["']?service:reference/;
const TOP_LEVEL_REGEX_3 = /PDPP_NEKO_BASE_URL:\s*\$\{PDPP_NEKO_BASE_URL-http:\/\/neko:8080\/neko\}/;
const TOP_LEVEL_REGEX_4 = /PDPP_NEKO_PROXY_ALLOWED_HOSTS:\s*\$\{PDPP_NEKO_PROXY_ALLOWED_HOSTS:-neko:8080\}/;
const TOP_LEVEL_REGEX_5 =
  /PDPP_STREAM_PLAYGROUND_NEKO_CDP_HTTP_URL:\s*\$\{PDPP_STREAM_PLAYGROUND_NEKO_CDP_HTTP_URL:-http:\/\/neko:9223\}/;
const TOP_LEVEL_REGEX_6 = /PDPP_NEKO_CDP_HTTP_URL:\s*\$\{PDPP_NEKO_CDP_HTTP_URL-http:\/\/neko:9223\}/;
const TOP_LEVEL_REGEX_7 =
  /PDPP_NEKO_WINDOW_SETTLE_URL:\s*\$\{PDPP_NEKO_WINDOW_SETTLE_URL:-http:\/\/neko:9223\/pdpp\/window-settle\}/;
const TOP_LEVEL_REGEX_8 = /NEKO_CONTROL_USERNAME:\s*\$\{NEKO_CONTROL_USERNAME:-admin\}/;
const TOP_LEVEL_REGEX_9 = /NEKO_CONTROL_PASSWORD:\s*\$\{NEKO_CONTROL_PASSWORD:-\}/;
const TOP_LEVEL_REGEX_10 = /NEKO_MEMBER_PROVIDER:\s*\$\{NEKO_MEMBER_PROVIDER:-multiuser\}/;
const TOP_LEVEL_REGEX_11 = /NEKO_MEMBER_MULTIUSER_ADMIN_PASSWORD:\s*\$\{NEKO_MEMBER_MULTIUSER_ADMIN_PASSWORD:-\}/;
const TOP_LEVEL_REGEX_12 = /NEKO_MEMBER_MULTIUSER_USER_PASSWORD:\s*\$\{NEKO_MEMBER_MULTIUSER_USER_PASSWORD:-\}/;
const TOP_LEVEL_REGEX_13 = /NEKO_PASSWORD:\s*\$\{NEKO_PASSWORD:-neko\}/;
const TOP_LEVEL_REGEX_14 = /PDPP_NEKO_SURFACE_CAP:\s*\$\{PDPP_NEKO_SURFACE_CAP:-1\}/;
const TOP_LEVEL_REGEX_15 = /PDPP_CHATGPT_REMOTE_CDP_URL:/;
const TOP_LEVEL_REGEX_16 = /web:[\s\S]*depends_on:[\s\S]*neko:[\s\S]*condition:\s*service_healthy/;
const TOP_LEVEL_REGEX_17 = /neko:[\s\S]*ports:[\s\S]*"\$\{NEKO_WEBRTC_PORT:-59000\}:\$\{NEKO_WEBRTC_PORT:-59000\}\/tcp"/;
const TOP_LEVEL_REGEX_18 = /xwininfo -root -display/;
const TOP_LEVEL_REGEX_19 = /PDPP_NEKO_BASE_URL=http:\/\/neko:8080\/neko/;
const TOP_LEVEL_REGEX_20 = /PDPP_NEKO_PROXY_ALLOWED_HOSTS=neko:8080/;
const TOP_LEVEL_REGEX_21 = /PDPP_STREAM_PLAYGROUND_NEKO_CDP_HTTP_URL=http:\/\/neko:9223/;
const TOP_LEVEL_REGEX_22 = /PDPP_NEKO_CDP_HTTP_URL=http:\/\/neko:9223/;
const TOP_LEVEL_REGEX_23 = /PDPP_NEKO_WINDOW_SETTLE_URL=http:\/\/neko:9223\/pdpp\/window-settle/;
const TOP_LEVEL_REGEX_24 = /NEKO_CONTROL_USERNAME=admin/;
const TOP_LEVEL_REGEX_25 = /NEKO_CONTROL_PASSWORD=\n/;
const TOP_LEVEL_REGEX_26 = /NEKO_USERNAME=user/;
const TOP_LEVEL_REGEX_27 = /NEKO_PASSWORD=neko/;
const TOP_LEVEL_REGEX_28 = /NEKO_MEMBER_PROVIDER=multiuser/;
const TOP_LEVEL_REGEX_29 = /NEKO_MEMBER_MULTIUSER_ADMIN_PASSWORD=\n/;
const TOP_LEVEL_REGEX_30 = /NEKO_MEMBER_MULTIUSER_USER_PASSWORD=\n/;
const TOP_LEVEL_REGEX_31 = /PDPP_NEKO_SURFACE_MODE=dynamic/;
const TOP_LEVEL_REGEX_32 = /PDPP_NEKO_SURFACE_CAP=3/;
const TOP_LEVEL_REGEX_33 = /PDPP_NEKO_STATIC_PROFILE_KEY=\n/;
const TOP_LEVEL_REGEX_34 = /neko:\s*[\s\S]*image: \$\{NEKO_IMAGE:-pdpp-neko:local\}/;
const TOP_LEVEL_REGEX_35 = /neko-allocator:\s*[\s\S]*NEKO_IMAGE: \$\{NEKO_IMAGE:-pdpp-neko:local\}/;
const TOP_LEVEL_REGEX_36 = /COPY docker\/neko\/xorg\.conf \/etc\/neko\/xorg\.conf/;
const TOP_LEVEL_REGEX_37 = /SCREEN="\$\{NEKO_DESKTOP_SCREEN:-1440x900@30\}"/;
const TOP_LEVEL_REGEX_38 = /WIDTH="\$\{SCREEN_WIDTH\}"/;
const TOP_LEVEL_REGEX_39 = /HEIGHT="\$\{SCREEN_HEIGHT\}"/;
const TOP_LEVEL_REGEX_40 = /xdotool search --onlyvisible --class RemoteBrowserApp/;
const TOP_LEVEL_REGEX_41 = /neko:[\s\S]*ports:[\s\S]*"\$\{NEKO_WEBRTC_PORT:-59000\}:\$\{NEKO_WEBRTC_PORT:-59000\}\/udp"/;

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { NekoSurfaceAllocatorClient } from "../runtime/neko-surface-allocator.ts";
import { resolveNekoBrowserSurfaceControllerOptions } from "../server/index.ts";
import type { BrowserSurfaceLeaseStore } from "../server/stores/browser-surface-lease-store.ts";
import { readShippedManifests } from "./helpers/shipped-manifests.ts";

/**
 * `resolveNekoBrowserSurfaceControllerOptions` only ever calls `listSurfaces`,
 * `listNonTerminalLeases`, and `repairStaleSurfaceActiveLeases` on the lease
 * store during option resolution (verified against server/index.js), and it
 * never calls the allocator's own methods here — it just plumbs the factory's
 * result through opaquely. Every other member below is a real, honestly-typed
 * stub that throws if ever actually invoked, so the fakes fully (not
 * partially) satisfy the real interfaces without a type-system escape hatch.
 */
function unimplemented(name: string): never {
  throw new Error(`test fake: ${name} is not implemented — this path should be unreachable in this test`);
}

function fakeLeaseStore(): BrowserSurfaceLeaseStore {
  return {
    clearSurfaceActiveLease: () => unimplemented("clearSurfaceActiveLease"),
    getLease: () => unimplemented("getLease"),
    getSurface: () => unimplemented("getSurface"),
    listLeases: () => unimplemented("listLeases"),
    // biome-ignore lint/suspicious/useAwait: mock preserves the production Promise contract and rejection timing
    async listNonTerminalLeases() {
      return [];
    },
    // biome-ignore lint/suspicious/useAwait: mock preserves the production Promise contract and rejection timing
    async listSurfaces() {
      return [];
    },
    readForConnectionIdentities: () => unimplemented("readForConnectionIdentities"),
    // biome-ignore lint/suspicious/noEmptyBlockStatements: skipped test callback is intentionally empty
    async repairStaleSurfaceActiveLeases() {},
    updateBrowserGenerationHash: () => unimplemented("updateBrowserGenerationHash"),
    updateLeaseTerminal: () => unimplemented("updateLeaseTerminal"),
    upsertLease: () => unimplemented("upsertLease"),
    upsertSurface: () => unimplemented("upsertSurface"),
    withLeaseTransaction: () => unimplemented("withLeaseTransaction"),
    withPersistenceUnitOfWork: () => unimplemented("withPersistenceUnitOfWork"),
  };
}

/**
 * `NekoSurfaceAllocatorClient` carries a private field, so no object literal
 * can structurally satisfy it (TS requires real class identity). Subclassing
 * gets a real instance while overriding the one method this path touches.
 */
class FakeNekoSurfaceAllocatorClient extends NekoSurfaceAllocatorClient {
  constructor() {
    super({ baseUrl: "http://allocator.test/api" });
  }
  override ensureSurface(): ReturnType<NekoSurfaceAllocatorClient["ensureSurface"]> {
    return unimplemented("ensureSurface");
  }
}

function fakeAllocator(): NekoSurfaceAllocatorClient {
  return new FakeNekoSurfaceAllocatorClient();
}

interface ResolvedNekoBrowserSurfaceOptions {
  browserSurfaceLeaseManager?: {
    isManagedConnector: (connectorId: string) => boolean;
  };
}

const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const COMPOSE_FILE = `${REPO_ROOT}docker-compose.yml`;
const OVERLAY_FILE = `${REPO_ROOT}docker-compose.neko.yml`;
const ENV_EXAMPLE_FILE = `${REPO_ROOT}.env.docker.example`;
const NEKO_DOCKERFILE = `${REPO_ROOT}docker/neko/Dockerfile`;
const NEKO_CHROMIUM_START = `${REPO_ROOT}docker/neko/start-chromium.sh`;
const CHATGPT_CONNECTOR_ID = "https://registry.pdpp.dev/connectors/chatgpt";
const CHASE_CONNECTOR_ID = "https://registry.pdpp.dev/connectors/chase";
const USAA_CONNECTOR_ID = "https://registry.pdpp.dev/connectors/usaa";
const AMAZON_CONNECTOR_ID = "https://registry.pdpp.dev/connectors/amazon";
const REDDIT_CONNECTOR_ID = "https://registry.pdpp.dev/connectors/reddit";
const MANAGED_CONNECTOR_IDS = [
  CHATGPT_CONNECTOR_ID,
  CHASE_CONNECTOR_ID,
  USAA_CONNECTOR_ID,
  AMAZON_CONNECTOR_ID,
  REDDIT_CONNECTOR_ID,
];

test("n.eko compose overlay uses service DNS instead of reference network namespace", async () => {
  const [overlay, envExample] = await Promise.all([readFile(OVERLAY_FILE, "utf8"), readFile(ENV_EXAMPLE_FILE, "utf8")]);

  assert.doesNotMatch(overlay, TOP_LEVEL_REGEX_2);
  assert.match(overlay, TOP_LEVEL_REGEX_3);
  assert.match(overlay, TOP_LEVEL_REGEX_4);
  assert.match(overlay, TOP_LEVEL_REGEX_5);
  assert.match(overlay, TOP_LEVEL_REGEX_6);
  assert.match(overlay, TOP_LEVEL_REGEX_7);
  assert.match(overlay, TOP_LEVEL_REGEX_8);
  assert.match(overlay, TOP_LEVEL_REGEX_9);
  assert.match(overlay, TOP_LEVEL_REGEX_10);
  assert.match(overlay, TOP_LEVEL_REGEX_11);
  assert.match(overlay, TOP_LEVEL_REGEX_12);
  assert.match(overlay, TOP_LEVEL_REGEX_1);
  assert.match(overlay, TOP_LEVEL_REGEX_13);
  assert.match(
    overlay,
    new RegExp(`PDPP_NEKO_MANAGED_CONNECTORS:\\s*\\$\\{PDPP_NEKO_MANAGED_CONNECTORS:-${CHATGPT_CONNECTOR_ID}\\}`)
  );
  assert.match(overlay, TOP_LEVEL_REGEX_14);
  assert.match(
    overlay,
    new RegExp(`PDPP_NEKO_STATIC_PROFILE_KEY:\\s*\\$\\{PDPP_NEKO_STATIC_PROFILE_KEY-${CHATGPT_CONNECTOR_ID}\\}`)
  );
  assert.doesNotMatch(overlay, TOP_LEVEL_REGEX_15);
  assert.match(overlay, TOP_LEVEL_REGEX_16);
  assert.match(overlay, TOP_LEVEL_REGEX_17);
  assert.match(overlay, TOP_LEVEL_REGEX_41);

  assert.match(envExample, TOP_LEVEL_REGEX_19);
  assert.match(envExample, TOP_LEVEL_REGEX_20);
  assert.match(envExample, TOP_LEVEL_REGEX_21);
  assert.match(envExample, TOP_LEVEL_REGEX_22);
  assert.match(envExample, TOP_LEVEL_REGEX_23);
  assert.match(envExample, TOP_LEVEL_REGEX_24);
  assert.match(envExample, TOP_LEVEL_REGEX_25);
  assert.match(envExample, TOP_LEVEL_REGEX_26);
  assert.match(envExample, TOP_LEVEL_REGEX_27);
  assert.match(envExample, TOP_LEVEL_REGEX_28);
  assert.match(envExample, TOP_LEVEL_REGEX_29);
  assert.match(envExample, TOP_LEVEL_REGEX_30);
  assert.match(envExample, new RegExp(`PDPP_NEKO_MANAGED_CONNECTORS=${MANAGED_CONNECTOR_IDS.join(",")}`));
  assert.match(envExample, TOP_LEVEL_REGEX_31);
  assert.match(envExample, TOP_LEVEL_REGEX_32);
  assert.match(envExample, TOP_LEVEL_REGEX_33);
});

test("static and dynamic n.eko paths expose DPR-1 portrait and landscape phone modes", async () => {
  const [overlay, dockerfile, xorg] = await Promise.all([
    readFile(OVERLAY_FILE, "utf8"),
    readFile(NEKO_DOCKERFILE, "utf8"),
    readFile(`${REPO_ROOT}docker/neko/xorg.conf`, "utf8"),
  ]);

  assert.match(overlay, TOP_LEVEL_REGEX_34);
  assert.match(overlay, TOP_LEVEL_REGEX_35);
  assert.match(dockerfile, TOP_LEVEL_REGEX_36);
  for (const mode of ["412x915_30.00", "915x412_30.00"]) {
    assert.match(xorg, new RegExp(`Modeline "${mode.replace(".", "\\.")}"`));
    assert.match(xorg, new RegExp(`Modes[\\s\\S]*"${mode.replace(".", "\\.")}"`));
  }
});

test("n.eko serves and captures the same configured desktop display", async () => {
  const source = await readFile(`${REPO_ROOT}docker/neko/start-neko.sh`, "utf8");
  const display = '"${DISPLAY_NAME}"';
  assert.ok(source.includes('DISPLAY_NAME="${NEKO_DESKTOP_DISPLAY:-${DISPLAY:-:99.0}}"'));
  assert.ok(source.includes(`--desktop.display ${display}`));
  assert.ok(source.includes(`--capture.video.display ${display}`));
});

test("the image installs the n.eko wrapper and Supervisor actually uses it", async () => {
  const source = await readFile(NEKO_DOCKERFILE, "utf8");
  assert.ok(source.includes("COPY docker/neko/start-neko.sh /usr/local/bin/start-neko.sh"));
  // The build looks for the base image's own command first, and stops when it is not there.
  const looks = source.indexOf('if ! grep -q "$neko_command" /etc/neko/supervisord.conf; then');
  const replaces = source.indexOf('sed -i "s#$neko_command#command=/usr/local/bin/start-neko.sh#" /etc/neko/supervisord.conf');
  assert.ok(looks > 0 && replaces > looks);
});

test("the n.eko image installs the executable named by the proxy supervisor", async () => {
  const [dockerfile, supervisor] = await Promise.all([
    readFile(NEKO_DOCKERFILE, "utf8"),
    readFile(`${REPO_ROOT}docker/neko/cdp-proxy.conf`, "utf8"),
  ]);
  const command = supervisor
    .split("\n")
    .find((line) => line.startsWith("command="))
    ?.slice("command=".length);
  assert.ok(command, "the supervisor names an executable");
  const copy = "COPY docker/neko/cdp-proxy.py ";
  const lines = dockerfile.split("\n");
  assert.equal(lines.find((line) => line.startsWith(copy))?.slice(copy.length), command);
  assert.ok(lines.some((line) => line.trim().startsWith("chmod +x ") && line.split(/[ ;]+/).includes(command)));
});

test("Patchright installer refuses a missing browser destination before reading packages", async () => {
  const script = join(REPO_ROOT, "docker/neko/install-patchright-chromium.sh");
  const result = spawnSync("/bin/bash", [script], { env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 5_000 });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /PLAYWRIGHT_BROWSERS_PATH must be set/);
  assert.doesNotMatch(result.stdout, /downloading/);
});

test("Patchright installer refuses a package without Chromium without a download or output", async () => {
  const root = await mkdtemp(join(tmpdir(), "neko-patchright-failure-"));
  try {
    const mod = join(root, "node_modules", "patchright-core");
    await mkdir(mod, { recursive: true });
    await writeFile(join(mod, "package.json"), JSON.stringify({ name: "patchright-core" }));
    await writeFile(join(mod, "browsers.json"), JSON.stringify({ browsers: [] }));
    const destination = join(root, "browser-output");
    const result = spawnSync("/bin/bash", [join(REPO_ROOT, "docker/neko/install-patchright-chromium.sh"), root], {
      env: { PATH: process.env.PATH, PLAYWRIGHT_BROWSERS_PATH: destination }, encoding: "utf8", timeout: 5_000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /no chromium descriptor/);
    assert.match(result.stderr, /failed to resolve chromium revision\/version/);
    assert.doesNotMatch(result.stdout, /downloading/);
    await assert.rejects(readFile(destination), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("Patchright installer reports download and incomplete archive failures without marking Chromium installed", async (t) => {
  for (const failure of ["download", "incomplete-archive"] as const) {
    await t.test(failure, async () => {
      const root = await mkdtemp(join(tmpdir(), "neko-patchright-archive-"));
      try {
        const mod = join(root, "node_modules", "patchright-core");
        const bin = join(root, "bin");
        await mkdir(mod, { recursive: true });
        await mkdir(bin);
        await writeFile(join(mod, "package.json"), JSON.stringify({ name: "patchright-core" }));
        await writeFile(join(mod, "browsers.json"), JSON.stringify({
          browsers: [{ name: "chromium", revision: "4321", browserVersion: "1.2.3.4" }],
        }));
        const unzipCalled = join(root, "unzip-called");
        await writeFile(join(bin, "curl"), failure === "download"
          ? "#!/bin/sh\necho 'synthetic CDN refusal' >&2\nexit 22\n"
          : "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        await writeFile(join(bin, "unzip"), "#!/bin/sh\n: > \"$PATCHRIGHT_UNZIP_WITNESS\"\nexit 0\n", { mode: 0o755 });
        const destination = join(root, "browser-output");
        const result = spawnSync("/bin/bash", [join(REPO_ROOT, "docker/neko/install-patchright-chromium.sh"), root], {
          encoding: "utf8",
          env: {
            PATH: `${bin}:${process.env.PATH}`,
            PLAYWRIGHT_BROWSERS_PATH: destination,
            PATCHRIGHT_UNZIP_WITNESS: unzipCalled,
          },
          timeout: 5_000,
        });
        assert.equal(result.error, undefined);
        assert.doesNotMatch(result.stdout, /installed chromium/);
        await assert.rejects(readFile(join(destination, "chromium-4321", "INSTALLATION_COMPLETE")), { code: "ENOENT" });
        if (failure === "download") {
          assert.equal(result.status, 22);
          assert.match(result.stderr, /synthetic CDN refusal/);
          await assert.rejects(readFile(unzipCalled), { code: "ENOENT" });
        } else {
          assert.equal(result.status, 1);
          assert.match(result.stderr, /expected chrome binary missing/);
          assert.equal(await readFile(unzipCalled, "utf8"), "");
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    });
  }
});

test("Chromium defaults its launch size to the active n.eko screen", async () => {
  const startScript = await readFile(NEKO_CHROMIUM_START, "utf8");

  assert.match(startScript, TOP_LEVEL_REGEX_37);
  assert.match(startScript, TOP_LEVEL_REGEX_38);
  assert.match(startScript, TOP_LEVEL_REGEX_39);
  assert.match(startScript, TOP_LEVEL_REGEX_40);
  assert.match(startScript, TOP_LEVEL_REGEX_18);
});

test("Chromium falls back to a usable window size for malformed n.eko screen dimensions", async () => {
  const source = await readFile(NEKO_CHROMIUM_START, "utf8");
  const start = source.indexOf("SCREEN=");
  const end = source.indexOf("# Binary selection", start);
  assert.ok(start >= 0 && end > start, "startup script has a window sizing block");
  const sizing = source.slice(start, end);
  const run = (screen: string) => {
    const result = spawnSync("/bin/sh", ["-eu", "-c", sizing + 'printf "%s,%s\\n" "$WIDTH" "$HEIGHT"'], {
      encoding: "utf8",
      env: { NEKO_DESKTOP_SCREEN: screen },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };

  assert.equal(run("390x844@30"), "390,844");
  assert.equal(run("1280x720"), "1280,720");
  for (const malformed of ["1600", "1440x", "x900", "1440x0", "14:40x900"]) {
    assert.equal(run(malformed), "1440,900", malformed);
  }
});

test("Chromium window watcher keeps each visible window covering the screen with its tab strip above it", async (t) => {
  const startScript = await readFile(NEKO_CHROMIUM_START, "utf8");
  const lines = startScript.split("\n");
  const start = lines.indexOf("read_screen_size() {");
  const end = lines.findIndex((line, index) => index > start && line.startsWith("trap "));
  assert.ok(start >= 0 && end > start, "resize functions must precede the process trap");
  const tabStrip = Number(/^TAB_STRIP_HEIGHT=(\d+)$/m.exec(startScript)?.[1]);
  assert.ok(tabStrip > 0, "the tab strip height is declared once");
  const functions = lines.slice(0, end).filter((line) => /^(TAB_STRIP_HEIGHT|MIN_WINDOW_WIDTH)=/u.test(line)).concat(lines.slice(start, end)).join("\n");
  assert.ok(functions.includes("fit_browser_windows_to_screen() {"));
  // Window boxes are "x y width height" as xwininfo reports the absolute position.
  const placed = (id: string, width: number, height: number) => `${id} 0 -${tabStrip} ${width} ${height}\n`;
  const cases = [
    { name: "both axes undersized", root: [1440, 900], boxes: ["0 -41 1438 939"], placed: [placed("101", 1440, 941)] },
    { name: "height alone undersized", root: [1440, 900], boxes: ["0 -41 1440 940"], placed: [placed("101", 1440, 941)] },
    { name: "width alone undersized", root: [1440, 900], boxes: ["0 -41 1439 941"], placed: [placed("101", 1440, 941)] },
    { name: "a new window opens at the top of the screen", root: [1440, 900], boxes: ["0 0 1440 900"], placed: [placed("101", 1440, 941)] },
    { name: "already placed", root: [1440, 900], boxes: ["0 -41 1440 941"], placed: [] },
    { name: "phone minimum width", root: [390, 844], boxes: ["0 -41 500 885"], placed: [] },
    { name: "oversized desktop", root: [1280, 720], boxes: ["0 -41 1500 950"], placed: [placed("101", 1280, 761)] },
    { name: "desktop window on a phone screen", root: [504, 904], boxes: ["0 -41 1440 945"], placed: [placed("101", 504, 945)] },
    {
      name: "only the second window is out of place",
      root: [1440, 900],
      boxes: ["0 -41 1440 941", "0 0 1440 900"],
      placed: [placed("102", 1440, 941)],
    },
    { name: "malformed geometry", root: [1440, 900], boxes: ["not-a-box"], placed: [], says: "start-chromium: cannot read the size of a browser window; trying again every second\n" },
    { name: "missing geometry", root: [1440, 900], boxes: [""], placed: [], says: "start-chromium: cannot read the size of a browser window; trying again every second\n" },
    { name: "missing root-screen width", root: ["", 900], boxes: ["0 0 200 200"], placed: [], says: "start-chromium: cannot read the screen size, so the browser window is not fitted; trying again every second\n" },
    { name: "unreadable root-screen height", root: [1440, "unknown"], boxes: ["0 0 200 200"], placed: [], says: "start-chromium: cannot read the screen size, so the browser window is not fitted; trying again every second\n" },
  ];

  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const dir = await mkdtemp(join(tmpdir(), "neko-window-resize-"));
      try {
        const log = join(dir, "place.log");
        const script = join(dir, "resize.sh");
        const ids = scenario.boxes.map((_, index) => String(101 + index));
        await writeFile(log, "");
        await writeFile(script, `${functions}\nfit_browser_windows_to_screen\n`);
        await writeFile(join(dir, "root"), `  Width: ${scenario.root[0]}\n  Height: ${scenario.root[1]}\n`);
        await writeFile(join(dir, "windows"), `${ids.join("\n")}\n`);
        for (const [index, box] of scenario.boxes.entries()) {
          const [x, y, width, height] = box.split(" ");
          await writeFile(
            join(dir, `box-${ids[index]}`),
            box === "" ? "" : `  Absolute upper-left X:  ${x}\n  Absolute upper-left Y:  ${y}\n  Width: ${width}\n  Height: ${height}\n`
          );
        }
        await writeFile(
          join(dir, "xwininfo"),
          [
            "#!/bin/sh",
            'if [ "$*" = "-root -display :99" ]; then cat "$FIXTURES/root"; exit 0; fi',
            'if [ "$1" = "-id" ] && [ "$3" = "-display" ] && [ "$4" = ":99" ]; then cat "$FIXTURES/box-$2"; exit 0; fi',
            "exit 1",
            "",
          ].join("\n"),
          { mode: 0o755 }
        );
        await writeFile(
          join(dir, "xdotool"),
          [
            "#!/bin/sh",
            '[ "$*" = "search --onlyvisible --class RemoteBrowserApp" ] || exit 1',
            'cat "$FIXTURES/windows"',
            "",
          ].join("\n"),
          { mode: 0o755 }
        );
        await writeFile(join(dir, "place-window.py"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PLACE_LOG"\n', {
          mode: 0o755,
        });

        // Run the real functions once, without launching Chromium or the watcher loop.
        const result = spawnSync("/bin/sh", [script], {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${dir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
            DISPLAY: ":99",
            FIXTURES: dir,
            PLACE_LOG: log,
          },
          timeout: 5000,
        });
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stderr, scenario.says ?? "");
        assert.equal(await readFile(log, "utf8"), scenario.placed.join(""));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  }
});

test("n.eko startup forwards explicit portrait and landscape profiles to the launcher", async (t) => {
  const source = await readFile(REPO_ROOT + "docker/neko/start-neko.sh", "utf8");
  const launcher = "exec /usr/bin/neko serve";
  assert.ok(source.includes(launcher));
  const fixtures = [
    { name: "portrait", screen: "390x844@30", desktop: ":14", display: ":7" },
    { name: "landscape", screen: "844x390@30", desktop: "", display: ":31" },
  ];
  for (const { name, screen, desktop, display } of fixtures) {
    await t.test(name, () => {
      const result = spawnSync(
        "/bin/sh", ["-eu", "-c", source.replace(launcher, "exec /usr/bin/printf '%s\\n' serve")],
        { env: { NEKO_DESKTOP_SCREEN: screen, NEKO_DESKTOP_DISPLAY: desktop, DISPLAY: display }, encoding: "utf8" },
      );
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      const args = result.stdout.trim().split("\n");
      const valueOf = (flag: string) => {
        const index = args.indexOf(flag);
        assert.notEqual(index, -1, flag);
        return args[index + 1];
      };
      assert.equal(valueOf("--desktop.screen"), screen);
      assert.equal(valueOf("--desktop.display"), desktop || display);
      assert.equal(valueOf("--capture.video.display"), desktop || display);
    });
  }
});

async function startupDisplay(env: NodeJS.ProcessEnv): Promise<string> {
  const source = await readFile(`${REPO_ROOT}docker/neko/start-neko.sh`, "utf8");
  const assignment = source.split("\n").find((line) => line.startsWith("DISPLAY_NAME="));
  assert.ok(assignment, "n.eko defines its desktop display before launching");
  const result = spawnSync("/bin/sh", ["-eu", "-c", `${assignment}\nprintf '%s\\n' "$DISPLAY_NAME"`],
    { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}

test("n.eko startup falls back to the container display when both display variables are absent", async () => {
  assert.equal(await startupDisplay({}), ":99.0");
  assert.equal(await startupDisplay({ NEKO_DESKTOP_DISPLAY: "", DISPLAY: "" }), ":99.0");
});

test("n.eko startup uses DISPLAY only when the dedicated desktop display is absent", async () => {
  assert.equal(await startupDisplay({ DISPLAY: ":7" }), ":7");
  assert.equal(await startupDisplay({ DISPLAY: ":7", NEKO_DESKTOP_DISPLAY: ":12" }), ":12");
});

async function startupNekoDefaultArg(flag: string, env: NodeJS.ProcessEnv): Promise<string> {
  const source = await readFile(REPO_ROOT + "docker/neko/start-neko.sh", "utf8");
  const line = source.split("\n").map((value) => value.trim())
    .find((value) => value.startsWith(flag + " "));
  assert.ok(line, "n.eko defines " + flag + " on the serve command");
  const args = line.slice(0, -1).trimEnd();
  const result = spawnSync("/bin/sh", ["-eu", "-c", "set -- " + args + '\nprintf "%s" "$2"'], {
    env, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("standalone n.eko remains loopback-bound unless the bind address is configured", async () => {
  assert.equal(await startupNekoDefaultArg("--server.bind", {}), "127.0.0.1:8080");
  assert.equal(await startupNekoDefaultArg("--server.bind", { NEKO_SERVER_BIND: "127.0.0.1:9090" }), "127.0.0.1:9090");
});

test("n.eko preserves the configured screen mode or supplies its default for an empty setting", async () => {
  assert.equal(await startupNekoDefaultArg("--desktop.screen", { NEKO_DESKTOP_SCREEN: "" }), "1280x720@30");
  assert.equal(await startupNekoDefaultArg("--desktop.screen", { NEKO_DESKTOP_SCREEN: "800x600@24" }), "800x600@24");
});

test("ChatGPT large-history guardrails are wired into Docker runtime config", async () => {
  const [compose, envExample] = await Promise.all([readFile(COMPOSE_FILE, "utf8"), readFile(ENV_EXAMPLE_FILE, "utf8")]);

  for (const key of [
    "PDPP_CHATGPT_MAX_DETAIL_FETCHES_PER_RUN",
    "PDPP_CHATGPT_MAX_RUN_WALL_CLOCK_MS",
    "PDPP_CHATGPT_DETAIL_RATE_LIMIT_STOP_AFTER",
  ]) {
    assert.ok(compose.includes(`${key}: ${"${"}${key}:-}`));
    assert.match(envExample, new RegExp(`^${key}=`, "m"));
  }
});

type OwnerPresentManifest = {
  connector_id: string;
  runtime_requirements: { bindings: { browser: { required: boolean } } };
  capabilities: {
    human_interaction: string[];
    refresh_policy: {
      recommended_mode: string;
      background_safe: boolean;
      interaction_posture?: string;
      assisted_after_owner_auth?: boolean;
    };
  };
};

test("USAA remains an owner-present managed n.eko connector in the committed runtime config, not background-safe", async () => {
  const usaaManifest = readShippedManifests().find((entry) => entry.file === "usaa.json")?.manifest as OwnerPresentManifest;
  const envExample = await readFile(ENV_EXAMPLE_FILE, "utf8");

  assert.equal(usaaManifest.connector_id, USAA_CONNECTOR_ID);
  assert.equal(usaaManifest.runtime_requirements.bindings.browser.required, true);
  assert.deepEqual(usaaManifest.capabilities.human_interaction, ["manual_action", "otp"]);
  assert.equal(usaaManifest.capabilities.refresh_policy.recommended_mode, "manual");
  assert.equal(usaaManifest.capabilities.refresh_policy.background_safe, false);
  assert.match(envExample, new RegExp(`PDPP_NEKO_MANAGED_CONNECTORS=.*${USAA_CONNECTOR_ID}`));
});

test("Amazon stays owner-present managed on n.eko while declaring a persistent session", async () => {
  const amazonManifest = readShippedManifests().find((entry) => entry.file === "amazon.json")?.manifest as OwnerPresentManifest;
  const envExample = await readFile(ENV_EXAMPLE_FILE, "utf8");

  assert.equal(amazonManifest.connector_id, AMAZON_CONNECTOR_ID);
  assert.equal(amazonManifest.runtime_requirements.bindings.browser.required, true);
  assert.deepEqual(amazonManifest.capabilities.human_interaction, ["manual_action", "otp"]);
  // What keeps Amazon owner-present is the MANAGED SURFACE (the n.eko
  // routing asserted below) plus its otp_likely posture — not the refresh
  // mode. This used to pin recommended_mode:"manual" alongside
  // background_safe:true, which is the contradiction the derived refresh
  // mode removes: the manifest cannot both say "the session persists, so
  // unattended refresh is safe" and "never refresh unattended". Mode is now
  // derived from the posture + background-safety pair.
  assert.equal(amazonManifest.capabilities.refresh_policy.interaction_posture, "otp_likely");
  assert.equal(amazonManifest.capabilities.refresh_policy.background_safe, true);
  assert.equal(amazonManifest.capabilities.refresh_policy.recommended_mode, "automatic");
  assert.equal(amazonManifest.capabilities.refresh_policy.assisted_after_owner_auth, true);
  assert.match(envExample, new RegExp(`PDPP_NEKO_MANAGED_CONNECTORS=.*${AMAZON_CONNECTOR_ID}`));
});

test("Reddit stays owner-present managed on n.eko while declaring a persistent session", async () => {
  const redditManifest = readShippedManifests().find((entry) => entry.file === "reddit.json")?.manifest as OwnerPresentManifest;
  const envExample = await readFile(ENV_EXAMPLE_FILE, "utf8");

  assert.equal(redditManifest.connector_id, REDDIT_CONNECTOR_ID);
  assert.equal(redditManifest.runtime_requirements.bindings.browser.required, true);
  // Reddit's own auto-login code documents the same class of friction as
  // Amazon (2FA/OTP on first login, Cloudflare challenge fallback to
  // manual_action) — human_interaction now declares that honestly instead
  // of under-stating it as bare "credentials".
  assert.deepEqual(redditManifest.capabilities.human_interaction, ["manual_action", "otp"]);
  // Same derivation as Amazon: the managed n.eko surface asserted below is
  // what keeps Reddit owner-present, not a hand-written mode string.
  assert.equal(redditManifest.capabilities.refresh_policy.interaction_posture, "otp_likely");
  assert.equal(redditManifest.capabilities.refresh_policy.background_safe, true);
  assert.equal(redditManifest.capabilities.refresh_policy.recommended_mode, "automatic");
  assert.equal(redditManifest.capabilities.refresh_policy.assisted_after_owner_auth, true);
  assert.match(envExample, new RegExp(`PDPP_NEKO_MANAGED_CONNECTORS=.*${REDDIT_CONNECTOR_ID}`));
});

// The tests above assert that USAA is present in the env-template string. That
// proves config but not routing: the controller does not grep the env file, it
// gates managed-surface acquisition on
// `browserSurfaceLeaseManager.isManagedConnector(connectorId)`
// (reference-implementation/runtime/controller.ts). A refactor of the
// connector-id alias/canonical-key resolution could leave USAA in the env
// template yet stop the parser from recognising it, silently dropping USAA back
// to the plain Docker path and `headed_browser_unavailable`. This test runs the
// real runtime config off the committed managed-connector list and asserts the
// parser still routes USAA — by both its canonical registry URL and its short
// connector key.
test("runtime config routes USAA to a managed n.eko surface from the committed connector list", async () => {
  const envExample = await readFile(ENV_EXAMPLE_FILE, "utf8");
  const managedLine = envExample.split("\n").find((line) => line.startsWith("PDPP_NEKO_MANAGED_CONNECTORS="));
  assert.ok(managedLine, "PDPP_NEKO_MANAGED_CONNECTORS must be defined in .env.docker.example");
  const managedConnectors = managedLine.slice("PDPP_NEKO_MANAGED_CONNECTORS=".length);
  assert.ok(
    managedConnectors.split(",").includes(USAA_CONNECTOR_ID),
    "committed managed-connector list must include the USAA connector id"
  );

  const options = (await resolveNekoBrowserSurfaceControllerOptions({
    createBrowserSurfaceAllocator: fakeAllocator,
    env: {
      PDPP_NEKO_ALLOCATOR_URL: "http://allocator.test/api",
      PDPP_NEKO_MANAGED_CONNECTORS: managedConnectors,
      PDPP_NEKO_PROFILE_STORAGE_POLICY: "persistent",
      PDPP_NEKO_PROFILE_STORAGE_ROOT: "/var/lib/pdpp/neko-profiles",
      PDPP_NEKO_SURFACE_CAP: "3",
      PDPP_NEKO_SURFACE_MODE: "dynamic",
    },
    getBrowserSurfaceLeaseStore: fakeLeaseStore,
  })) as ResolvedNekoBrowserSurfaceOptions;

  assert.ok(options.browserSurfaceLeaseManager);
  // The controller calls isManagedConnector with whatever connector id the run
  // carries. Both the canonical registry URL and the short key must resolve so
  // USAA acquires a managed surface instead of failing headed_browser_unavailable.
  assert.equal(options.browserSurfaceLeaseManager.isManagedConnector(USAA_CONNECTOR_ID), true);
  assert.equal(options.browserSurfaceLeaseManager.isManagedConnector("usaa"), true);
});

async function nekoLauncherArgs(env: NodeJS.ProcessEnv): Promise<string[]> {
  const source = await readFile(`${REPO_ROOT}docker/neko/start-neko.sh`, "utf8");
  assert.ok(source.includes("exec /usr/bin/neko serve"));
  const fixture = source.replace("exec /usr/bin/neko serve", 'set -- serve');
  const result = spawnSync("/bin/sh", ["-eu", "-c", fixture + '\nfor arg do printf "%s\\n" "$arg"; done\n'], {
    encoding: "utf8",
    env,
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trimEnd().split("\n");
}

test("n.eko launch retains the configured path prefix and proxy flag", async () => {
  const args = await nekoLauncherArgs({ NEKO_SERVER_PATH_PREFIX: "/fixture/", NEKO_SERVER_PROXY: "true" });
  assert.equal(args[args.indexOf("--server.path_prefix") + 1], "/fixture/");
  assert.ok(args.includes("--server.proxy=true"));
});

test("n.eko launch passes each ICE settings array as a single argument", async () => {
  const front = '[{ "urls": ["stun:front.invalid"] }]';
  const back = '[{ "urls": ["stun:back.invalid"] }]';
  const args = await nekoLauncherArgs({ NEKO_WEBRTC_ICESERVERS: front, NEKO_WEBRTC_ICESERVERS_BACKEND: back });
  assert.equal(args[args.indexOf("--webrtc.iceservers.frontend") + 1], front);
  assert.equal(args[args.indexOf("--webrtc.iceservers.backend") + 1], back);
});

test("Patchright installer rejects incomplete Chromium metadata before invoking curl", async () => {
  const root = await mkdtemp(join(tmpdir(), "patchright-invalid-chromium-"));
  try {
    const mod = join(root, "node_modules", "patchright-core");
    await mkdir(mod, { recursive: true });
    await writeFile(join(mod, "package.json"), JSON.stringify({ name: "patchright-core" }));
    await writeFile(join(mod, "browsers.json"), JSON.stringify({ browsers: [{ name: "chromium", revision: "1234" }] }));
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "curl"), "#!/bin/sh\nprintf 'unexpected curl invocation\\n' >&2\nexit 99\n", { mode: 0o755 });
    const result = spawnSync("/bin/bash", [join(REPO_ROOT, "docker/neko/install-patchright-chromium.sh"), root], {
      env: { PATH: bin + ":" + process.env.PATH, PLAYWRIGHT_BROWSERS_PATH: join(root, "unused-browser-output") },
      encoding: "utf8", timeout: 5_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /invalid chromium revision\/version/);
    assert.doesNotMatch(result.stderr, /unexpected curl invocation/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
