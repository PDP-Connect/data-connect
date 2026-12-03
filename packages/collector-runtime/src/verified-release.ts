// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A connector release whose artifact was verified against its digest, together
 * with the exact entry file that was verified. The runner reuses a saved scan
 * position only for a run that carries one, because a position means what the
 * code that emitted it says, and only an immutable, verified artifact names code
 * that cannot change under the same command line.
 *
 * Only {@link attestVerifiedRelease} makes one, and only the release resolver
 * (`prepareConnectorSpec` in the local collector) calls it, after the artifact
 * is verified and only for the exact bundled launch. A copy or an object literal
 * is not one: the runner checks the issuing registry, so a digest string put into
 * a spec by any other caller never grants resume.
 */
export interface VerifiedRelease {
  /** Executable the verified file runs under. */
  readonly command: string;
  /** Digest the artifact was verified against. */
  readonly digest: string;
  /** Absolute path of the verified entry file; it must be the run's only argument. */
  readonly entrypoint: string;
}

const issued = new WeakSet<object>();

/** Record that `digest` was verified for the file at `entrypoint`, run by `command`. Call only after verification. */
export function attestVerifiedRelease(input: { command: string; digest: string; entrypoint: string }): VerifiedRelease {
  const release: VerifiedRelease = Object.freeze({
    command: input.command,
    digest: input.digest,
    entrypoint: input.entrypoint,
  });
  issued.add(release);
  return release;
}

/**
 * The release a run may resume under: one the resolver attested, launched exactly
 * as attested: the same command with the verified file as its only argument. Any
 * other argument could name code the installer never verified, running before,
 * beside or instead of it.
 */
export function resumableRelease(
  release: VerifiedRelease | undefined,
  launch: { args: readonly string[]; command: string }
): VerifiedRelease | null {
  return release &&
    issued.has(release) &&
    launch.command === release.command &&
    launch.args.length === 1 &&
    launch.args[0] === release.entrypoint
    ? release
    : null;
}

/**
 * Environment variables a verified run does not receive: those that make the interpreter or the dynamic loader
 * run code, or change which file a module specifier resolves to, when the command line names neither. The run of a
 * verified release is the verified file and nothing else: `NODE_OPTIONS` can carry `--import` or `--require` of a
 * mutable file, and a preloaded library runs before the interpreter starts.
 *
 * Whole families go, not a list of names, because a list drifts as Node and the loaders add variables: every
 * `NODE_*`, `LD_*` and `DYLD_*` variable, plus `OPENSSL_CONF` and `OPENSSL_MODULES` (an OpenSSL configuration can
 * load provider modules) and `GCONV_PATH` (the C library loads conversion modules from it). The exceptions are
 * the `NODE_*` variables Node's own reference (`node(1)`, "Environment variables") describes as neither loading
 * code nor changing resolution: trust anchors and TLS verification, warning and colour output.
 *
 * An allowlist (a small audited set the run may see) was considered and not adopted. What a bundled connector
 * reads lives in its signed artifact, which this repository does not contain, and it is open-ended by design:
 * each collection profile names its own override variables (`CODEX_HOME`, `CLAUDE_CODE_HOME`,
 * `CODEX_SESSIONS_DIR`, ...), the connectors also read paths such as `IMESSAGE_DB_PATH` or `GOOGLE_TAKEOUT_DIR`,
 * and the operating system supplies others (`HOME`, `USERPROFILE`, `APPDATA`, `SystemRoot`, `XDG_*`, `TMPDIR`,
 * locale, proxy). An allowlist that misses one breaks collection for some people without a sign, and nothing
 * here can show it complete. The families above are finite and documented, and they are the ones that load code.
 *
 * Stripped, not refused: refusing would let the same code run, only without a saved position, so a source larger
 * than one sync's budget would never finish for anyone who has `NODE_OPTIONS=--max-old-space-size=...` in their
 * shell.
 */
const CODE_LOADING_ENV_PREFIXES: readonly string[] = ["NODE_", "LD_", "DYLD_"];
const CODE_LOADING_ENV_NAMES: ReadonlySet<string> = new Set(["GCONV_PATH", "OPENSSL_CONF", "OPENSSL_MODULES"]);
const HARMLESS_NODE_ENV_NAMES: ReadonlySet<string> = new Set([
  "NODE_DISABLE_COLORS",
  "NODE_EXTRA_CA_CERTS",
  "NODE_NO_WARNINGS",
  "NODE_PENDING_DEPRECATION",
  "NODE_TLS_REJECT_UNAUTHORIZED",
  "NODE_USE_SYSTEM_CA",
]);

function loadsCode(name: string): boolean {
  // Windows environments are case-insensitive, so names compare in upper case.
  const upper = name.toUpperCase();
  if (HARMLESS_NODE_ENV_NAMES.has(upper)) {
    return false;
  }
  return CODE_LOADING_ENV_NAMES.has(upper) || CODE_LOADING_ENV_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/** `env` without the variables that load code the command line does not name. */
export function withoutCodeLoadingEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !loadsCode(name)));
}
