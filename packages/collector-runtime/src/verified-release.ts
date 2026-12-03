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
 * is verified. A copy or an object literal is not one: the runner checks the
 * issuing registry, so a digest string put into a spec by any other caller never
 * grants resume.
 */
export interface VerifiedRelease {
  /** Digest the artifact was verified against. */
  readonly digest: string;
  /** Absolute path of the verified entry file; the run's arguments must name it. */
  readonly entrypoint: string;
}

const issued = new WeakSet<object>();

/** Record that `digest` was verified for the file at `entrypoint`. Call only after verification. */
export function attestVerifiedRelease(input: { digest: string; entrypoint: string }): VerifiedRelease {
  const release: VerifiedRelease = Object.freeze({ digest: input.digest, entrypoint: input.entrypoint });
  issued.add(release);
  return release;
}

/** The release a run may resume under: one the resolver attested, whose verified file is what the run launches. */
export function resumableRelease(
  release: VerifiedRelease | undefined,
  args: readonly string[]
): VerifiedRelease | null {
  return release && issued.has(release) && args.includes(release.entrypoint) ? release : null;
}
