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
 * Environment variables that make the interpreter or the dynamic loader run code
 * the command line does not name. The run of a verified release is the verified
 * file and nothing else, so none of these reach it: `NODE_OPTIONS` can carry
 * `--import` or `--require` of a mutable file, and a preloaded library runs
 * before the interpreter starts.
 *
 * Node's command-line reference (`node(1)`, "Environment variables") names
 * `NODE_OPTIONS`, `NODE_PATH` (extra module search path), `NODE_PRESERVE_SYMLINKS`
 * (changes which file a specifier resolves to), `NODE_COMPILE_CACHE` (compiled
 * code read back from a directory) and `OPENSSL_CONF` / `OPENSSL_MODULES` (an
 * OpenSSL configuration can load provider modules). The loader variables come
 * from `ld.so(8)` and `dyld(1)`.
 *
 * Stripped, not refused: refusing would let the same code run, only without a
 * saved position, so a source larger than one sync's budget would never finish
 * for anyone who has `NODE_OPTIONS=--max-old-space-size=...` in their shell.
 */
const CODE_LOADING_ENV_NAMES: ReadonlySet<string> = new Set([
  "DYLD_FALLBACK_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "LD_AUDIT",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "NODE_COMPILE_CACHE",
  "NODE_OPTIONS",
  "NODE_PATH",
  "NODE_PRESERVE_SYMLINKS",
  "OPENSSL_CONF",
  "OPENSSL_MODULES",
]);

/** `env` without the variables that load code the command line does not name. Names compare in upper case: Windows environments are case-insensitive. */
export function withoutCodeLoadingEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !CODE_LOADING_ENV_NAMES.has(name.toUpperCase())));
}
