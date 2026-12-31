// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  buildPairwiseInstanceBindings,
  type PairwiseAsIdentityContextSlot,
  readPairwiseAsInstanceAuthority,
  recordPairwiseAsInstanceAuthority,
} from "./pairwise-as-context.ts";
import {
  getPairwiseV1Handle,
  OWNER_READ_CLIENT_ID,
  type PairwiseGrant,
  PairwiseIdentityContextError,
  type PairwiseInstanceBinding,
  projectPairwiseGrant,
} from "./pairwise-identity.ts";
import { isReadableConnection } from "./stores/connector-instance-store.ts";

/**
 * The AS owns the fact "which stored instance does this per-app handle name".
 * `pdpp_instance_bindings` carries it to the RS inside the introspection
 * response (spec-core, introspection response); nothing is stored on a token
 * and nothing is cached, so every token reads through the current facts.
 *
 * The owner sector is `owner-account:v1` for the `@owner` client (see
 * `PairwiseAsIdentityContextSlot.initializeFromStorage`): one fixed sector per
 * issuer, so owner handles are stable across requests and unique across
 * sources because the handle input is the stored instance id.
 */

export interface PairwiseBindingInstance {
  connectorId: string;
  connectorInstanceId: string;
  ownerSubjectId: string;
  revokedAt: string | null;
  sourceBinding?: unknown;
  status: string;
}

export interface PairwiseDeclaredSource {
  declarationVersion: string;
  sourceId: string;
}

export interface PairwiseBindingSources {
  context: PairwiseAsIdentityContextSlot;
  /**
   * The source the connector declares, or null when it declares none (not registered, or no declaration). Failing to
   * find out, such as an unreadable manifest or a storage error, must throw: null means "undeclared", and the backfill
   * and `attach` treat the two differently.
   */
  declaredSource(connectorId: string): Promise<PairwiseDeclaredSource | null>;
  getInstance(connectorInstanceId: string): Promise<PairwiseBindingInstance | null>;
  /** Every instance of the person the checked token belongs to. */
  listOwnerInstances(token: IntrospectionInfo): Promise<readonly PairwiseBindingInstance[]>;
  /**
   * Every owner on the install, for the start-up backfill, which is install-wide on purpose. Each owner lists its own
   * instances, so no caller passes a raw subject id around.
   */
  listInstanceOwners(): Promise<readonly PairwiseBackfillOwner[]>;
  /**
   * Install-wide repair run at the start of each backfill pass: point retained declaration versions at the source
   * their instance's current authority names (see alignPairwiseAuthorityVersionsWithCurrent). Absent in tests that
   * have no storage.
   */
  alignAuthorityVersions?(): Promise<number>;
}

type IntrospectionInfo = Record<string, unknown> & { active?: boolean };

type ResolvedGrant = PairwiseGrant & {
  grant_id: string;
  source_declaration: { version: string };
};

export interface PairwiseBindingProducer {
  /**
   * Add `pdpp_instance_bindings` to an active client or owner introspection response, and for a client the grant as
   * its app sees it (`client_visible_grant`, which the wire answer carries inside `authorization_details`). It never fails the
   * introspection: when the bindings cannot be built, for any reason, the answer comes back as it was given and
   * `onAttachError` is told. The resource side reads absent bindings as `grant_invalid`.
   */
  attach(info: IntrospectionInfo): Promise<IntrospectionInfo>;
  /**
   * The grant of an active client token as its app may see it: the subject, grantors and instances named by the
   * app's own pairwise identifiers, never a stored id. Returns null when it cannot be built, for any reason, and
   * `onAttachError` is told; the caller then leaves the grant out rather than showing a stored id.
   */
  clientGrant(info: IntrospectionInfo): Promise<ResolvedGrant | null>;
  /**
   * The handle by which the app of a stored grant knows one instance the grant covers, the same as in `clientGrant` and
   * on the records it reads. The grant says which app, person and source. For what the server sends an app outside a token check. Throws when the handle cannot be made.
   */
  clientInstanceHandle(grant: Omit<PairwiseGrant, "streams">, connectorInstanceId: string): Promise<string>;
  /**
   * Record the instance authority every existing instance needs. Each owner and each instance is tried on its own, so
   * one that fails does not stop the rest. Recording is idempotent, so a caller may run it again to retry. When
   * `signal` aborts, it stops before the next owner and the next instance, so nothing is read or written after the
   * stop except the step already in progress, and it returns what it had.
   */
  backfill(signal?: AbortSignal): Promise<PairwiseBackfillOutcome>;
}

/** One owner of the install, as the start-up backfill sees it. */
export interface PairwiseBackfillOwner {
  /** Every instance of this owner. */
  instances(): Promise<readonly PairwiseBindingInstance[]>;
}

export interface PairwiseBackfillOutcome {
  /** How many owners or instances could not be listed or recorded this pass. */
  failures: number;
  /**
   * The stored ids of the instances whose connector declares no source. That is not a failure: there is nothing to
   * record for them. Ids only: what this returns is logged, and an instance object carries its owner's subject id.
   */
  undeclared: readonly string[];
}

/**
 * What a failed backfill step was working on: an owner whose instances could not be listed, or one instance. It is
 * what gets logged, so it names no account: the owner is its place in this pass (1-based), and the instance is its
 * stored connector and instance ids.
 */
export interface PairwiseBackfillScope {
  connectorId?: string;
  connectorInstanceId?: string;
  ownerOrdinal?: number;
}

export interface PairwiseAttachFailure {
  connectorId?: string | undefined;
  stage: "owner_source" | "owner_handle" | "client_authority" | "attach";
}

export interface PairwiseBindingProducerOptions {
  /**
   * Told when the backfill cannot list one owner's instances, or cannot record one instance's authority; the
   * backfill goes on with the rest and counts the failure so the caller can retry. The instance is not lost: once
   * `attach` is wired into token checks, a client check records its authority again when a grant names it, and until
   * then the missing mapping is a missing binding (the RS answers 403 grant_invalid).
   */
  onBackfillError?: (scope: PairwiseBackfillScope, error: unknown) => void;
  /** Told when `attach` could not build the bindings, or one owner instance's binding, and went on without it. */
  onAttachError?: (info: IntrospectionInfo, error: unknown, failure?: PairwiseAttachFailure) => void;
  /** Reports a source absence without owner or instance identifiers. */
  onOwnerSourceMissing?: (connectorId: string) => void;
}

export function createPairwiseBindingProducer(
  sources: PairwiseBindingSources,
  options: PairwiseBindingProducerOptions = {}
): PairwiseBindingProducer {
  const { context } = sources;
  let authorityRepair: Promise<number> | undefined;

  // Join before acquiring a database connection. The repair already uses one connection at a time.
  function alignAuthorityVersions(): Promise<number> | undefined {
    if (!sources.alignAuthorityVersions) return;
    authorityRepair ??= sources.alignAuthorityVersions().finally(() => { authorityRepair = undefined; });
    return authorityRepair;
  }

  // A diagnostic hook is told after the fact. One that throws must not stop the work it reports on, so a throw is
  // dropped here: the failure it was told about is already counted or handled by the caller.
  function reportBackfillError(scope: PairwiseBackfillScope, error: unknown): void {
    try {
      options.onBackfillError?.(scope, error);
    } catch {
      // see above
    }
  }
  function reportAttachError(info: IntrospectionInfo, error: unknown, failure: PairwiseAttachFailure): void {
    try {
      options.onAttachError?.(info, error, failure);
    } catch {
      // see above
    }
  }

  /** The source a connector declares, or null when it declares none; a declaration with an empty id or version is refused. */
  async function declaredFor(connectorId: string): Promise<PairwiseDeclaredSource | null> {
    const declared = await sources.declaredSource(connectorId);
    if (!declared) {
      return null;
    }
    if (!declared.sourceId) {
      throw new PairwiseIdentityContextError(`Connector ${connectorId} declares an empty source id`);
    }
    if (!declared.declarationVersion) {
      throw new PairwiseIdentityContextError(`Connector ${connectorId} declares an empty source declaration version`);
    }
    return declared;
  }

  /**
   * Authority is derived from the instance store and the registered manifest, never from a grant. A grant only
   * names the declaration version it was issued under, and only when its source is still this instance's.
   *
   * An authority already recorded for that exact version is kept, not rewritten: it may carry accepted legacy
   * source aliases this code does not know, and recording the same version again with none would conflict with
   * them. It is only checked to name the source the instance declares; a different source is a conflict. If a
   * writer that knows the aliases lands between the read and the write here, its authority is accepted on the
   * same terms: any aliases, the declared source.
   */
  async function recordAuthority(
    instance: PairwiseBindingInstance,
    grant?: { sourceId: string; version: string },
    alignOnMismatch = false
  ): Promise<"recorded" | "undeclared"> {
    const declared = await declaredFor(instance.connectorId);
    if (!declared) {
      return "undeclared";
    }
    if (grant && grant.sourceId === declared.sourceId && !grant.version) {
      throw new PairwiseIdentityContextError(`The grant for source ${grant.sourceId} names an empty declaration version`);
    }
    const declarationVersion = grant?.sourceId === declared.sourceId ? grant.version : declared.declarationVersion;
    // The install-wide align only repairs a version row a source move left stale, which is exactly the case where
    // the current row already names the declared source. A genuine conflict (the current row names another source
    // too) cannot be repaired by it, so it throws at once instead of paying a system-scope write scan on every
    // request naming the instance.
    // Every repair step that can fail reports its own failure with the conflict that triggered the repair appended,
    // so the reported attach error never loses that conflict to a later read or align failure.
    const repairFailure = (action: string, error: unknown, original: PairwiseIdentityContextError) => {
      const detail = error instanceof Error ? error.message : String(error);
      return new PairwiseIdentityContextError(`${action} failed (${detail}); original conflict: ${original.message}`);
    };
    const alignStaleVersionOrThrow = async (original: PairwiseIdentityContextError): Promise<boolean> => {
      if (!alignOnMismatch || !sources.alignAuthorityVersions) {
        return false;
      }
      let current: Awaited<ReturnType<typeof readPairwiseAsInstanceAuthority>>;
      try {
        current = await readPairwiseAsInstanceAuthority(instance.connectorInstanceId, instance.ownerSubjectId);
      } catch (readError) {
        throw repairFailure(
          "Reading the current authority before aligning retained declaration versions",
          readError,
          original
        );
      }
      if (current?.canonicalSourceId !== declared.sourceId) {
        return false;
      }
      try {
        await alignAuthorityVersions();
      } catch (alignError) {
        throw repairFailure("Aligning retained declaration versions with the current authority", alignError, original);
      }
      return true;
    };
    const retained = await readPairwiseAsInstanceAuthority(
      instance.connectorInstanceId,
      instance.ownerSubjectId,
      declarationVersion
    );
    if (retained) {
      if (retained.canonicalSourceId !== declared.sourceId) {
        const conflict = new PairwiseIdentityContextError(
          "Retained instance source authority conflicts with accepted declaration"
        );
        if (await alignStaleVersionOrThrow(conflict)) {
          return recordAuthority(instance, grant, false);
        }
        throw conflict;
      }
      return "recorded";
    }
    try {
      await recordPairwiseAsInstanceAuthority({
        canonicalSourceId: declared.sourceId,
        declarationVersion,
        internalInstanceId: instance.connectorInstanceId,
        subjectId: instance.ownerSubjectId,
      });
    } catch (error) {
      if (!(error instanceof PairwiseIdentityContextError)) {
        throw error;
      }
      let winner: Awaited<ReturnType<typeof readPairwiseAsInstanceAuthority>>;
      try {
        winner = await readPairwiseAsInstanceAuthority(
          instance.connectorInstanceId,
          instance.ownerSubjectId,
          declarationVersion
        );
      } catch (readError) {
        throw repairFailure("Re-reading the retained authority after a record failure", readError, error);
      }
      if (winner?.canonicalSourceId !== declared.sourceId) {
        if (await alignStaleVersionOrThrow(error)) {
          return recordAuthority(instance, grant, false);
        }
        throw error;
      }
    }
    return "recorded";
  }

  /**
   * TRANSITION REPAIR, on the introspection request path once `attach` is wired into token checks. The boot backfill records authority for the instances
   * that exist at start-up. An instance created after boot has no authority row until something records one, and
   * nothing at creation does yet, so each client introspection records the authority of the instances its grant
   * names (idempotent, and only for an instance of the token's own subject).
   *
   * Exit criterion: delete this function and its call in `clientBindings` once creating an instance, or
   * registering or updating its manifest, records the authority itself. At that point no introspection writes, and
   * the real-server test that asserts the first introspection recorded authority becomes an assertion that it did
   * not.
   */
  async function repairAuthorityForGrant(info: IntrospectionInfo): Promise<void> {
    const grant = info.grant as ResolvedGrant;
    const subjectId = info.subject_id as string;
    const internalIds = new Set(grant.streams.flatMap((stream) => stream.instance_ids ?? []));
    for (const internalId of internalIds) {
      // One instance whose declaration or storage fails is reported and skipped. It must not take the repair of the
      // grant's other instances, or the client bindings built after it, down with it (owner bindings isolate the same way).
      let connectorId: string | undefined;
      try {
        const instance = await sources.getInstance(internalId);
        if (instance?.ownerSubjectId !== subjectId) {
          continue;
        }
        connectorId = instance.connectorId;
        await recordAuthority(instance, { sourceId: grant.source.id, version: grant.source_declaration.version }, true);
      } catch (error) {
        reportAttachError(info, error, { connectorId, stage: "client_authority" });
      }
    }
  }

  async function clientBindings(
    info: IntrospectionInfo
  ): Promise<{ client_visible_grant: ResolvedGrant; pdpp_instance_bindings: readonly PairwiseInstanceBinding[] }> {
    const grant = info.grant as ResolvedGrant;
    const subjectId = info.subject_id as string;
    const clientId = info.client_id as string;
    await context.ensureClientSector(clientId);
    await repairAuthorityForGrant(info);
    const projected = await projectPairwiseGrant(grant, subjectId, context);
    const bindings = await buildPairwiseInstanceBindings({
      clientId,
      context,
      internalSubjectId: subjectId,
      target: {
        grant: projected,
        kind: "core",
        resolvedInstances: grant.streams.flatMap((stream) =>
          (stream.instance_ids ?? []).map((rsInstance) => ({
            rs_instance: rsInstance,
            source_id: grant.source.id,
            stream: stream.name,
          }))
        ),
      },
    });
    return { client_visible_grant: projected, pdpp_instance_bindings: bindings };
  }

  async function ownerBindings(info: IntrospectionInfo): Promise<readonly PairwiseInstanceBinding[]> {
    const subjectId = info.subject_id as string;
    const clientSector = context.resolveClientSector(OWNER_READ_CLIENT_ID);
    const bindings: PairwiseInstanceBinding[] = [];
    const missingSources = new Set<string>();
    // Reading a connector's source checks its installed files byte by byte: once per connector in one answer, however
    // many connections use it. Nothing is kept for the next answer.
    const declaredByConnector = new Map<string, ReturnType<typeof declaredFor>>();
    const declaredOnce = (connectorId: string) => {
      const declared = declaredByConnector.get(connectorId) ?? declaredFor(connectorId);
      declaredByConnector.set(connectorId, declared);
      return declared;
    };
    for (const instance of await sources.listOwnerInstances(info)) {
      if (!isReadableConnection(instance)) {
        continue;
      }
      let stage: PairwiseAttachFailure["stage"] = "owner_source";
      try {
        const declared = await declaredOnce(instance.connectorId);
        if (!declared) {
          if (!missingSources.has(instance.connectorId)) {
            missingSources.add(instance.connectorId);
            try {
              options.onOwnerSourceMissing?.(instance.connectorId);
            } catch {
              // Diagnostics never affect the answer.
            }
          }
          continue;
        }
        stage = "owner_handle";
        bindings.push({
          instance_id: await getPairwiseV1Handle({
            clientId: OWNER_READ_CLIENT_ID,
            clientSector,
            internalId: instance.connectorInstanceId,
            issuer: context.issuer,
            kind: "instance",
            sourceId: declared.sourceId,
            subjectId,
          }),
          rs_instance: instance.connectorInstanceId,
          source_id: declared.sourceId,
        });
      } catch (error) {
        // One instance whose source cannot be resolved is a missing binding for that instance alone, and it is
        // reported: it is not the same as an instance whose connector declares no source.
        reportAttachError(info, error, { connectorId: instance.connectorId, stage });
      }
    }
    return bindings;
  }

  return {
    async clientInstanceHandle({ client: { client_id: clientId }, source, subject }, connectorInstanceId) {
      await context.ensureClientSector(clientId);
      return await getPairwiseV1Handle({
        clientId,
        clientSector: context.resolveClientSector(clientId),
        internalId: connectorInstanceId,
        issuer: context.issuer,
        kind: "instance",
        sourceId: source.id,
        subjectId: subject.id,
      });
    },
    async clientGrant(info) {
      if (info.active !== true || info.pdpp_token_kind !== "client") {
        return null;
      }
      try {
        await context.ensureClientSector(info.client_id as string);
        await repairAuthorityForGrant(info);
        return await projectPairwiseGrant(info.grant as ResolvedGrant, info.subject_id as string, context);
      } catch (error) {
        reportAttachError(info, error, { stage: "attach" });
        return null;
      }
    },
    async attach(info) {
      if (info.active !== true) {
        return info;
      }
      try {
        if (info.pdpp_token_kind === "client") {
          return { ...info, ...(await clientBindings(info)) };
        }
        if (info.pdpp_token_kind === "owner") {
          return { ...info, pdpp_instance_bindings: await ownerBindings(info) };
        }
      } catch (error) {
        // An unprovable mapping, or a storage error while proving it, is a missing binding: the RS answers 403
        // grant_invalid, and the introspection itself is not made to fail.
        reportAttachError(info, error, { stage: "attach" });
      }
      return info;
    },
    async backfill(signal) {
      let failures = 0;
      const undeclared: string[] = [];
      if (signal?.aborted) {
        return { failures, undeclared };
      }
      try {
        await alignAuthorityVersions();
      } catch (error) {
        failures += 1;
        reportBackfillError({}, error);
      }
      let owners: readonly PairwiseBackfillOwner[];
      try {
        owners = await sources.listInstanceOwners();
      } catch (error) {
        reportBackfillError({}, error);
        return { failures: failures + 1, undeclared };
      }
      let ownerOrdinal = 0;
      for (const owner of owners) {
        if (signal?.aborted) {
          break;
        }
        ownerOrdinal += 1;
        let instances: readonly PairwiseBindingInstance[];
        try {
          instances = await owner.instances();
        } catch (error) {
          failures += 1;
          reportBackfillError({ ownerOrdinal }, error);
          continue;
        }
        for (const instance of instances) {
          if (signal?.aborted) {
            break;
          }
          try {
            if ((await recordAuthority(instance)) === "undeclared") {
              undeclared.push(instance.connectorInstanceId);
            }
          } catch (error) {
            failures += 1;
            reportBackfillError(
              { connectorId: instance.connectorId, connectorInstanceId: instance.connectorInstanceId, ownerOrdinal },
              error
            );
          }
        }
      }
      return { failures, undeclared };
    },
  };
}

/**
 * Run `backfill` again after each delay until a pass has no failures, the delays run out, or `signal` aborts. The
 * signal is handed to the pass in progress, and the returned promise settles only once that pass has returned, so a
 * caller that waits for it knows nothing is still touching storage. Returns the last outcome, or null when it was
 * aborted before any retry ran.
 */
export async function retryPairwiseBackfill(options: {
  backfill: (signal?: AbortSignal) => Promise<PairwiseBackfillOutcome>;
  delaysMs: readonly number[];
  signal?: AbortSignal;
  wait?: (ms: number, signal?: AbortSignal) => Promise<void>;
}): Promise<PairwiseBackfillOutcome | null> {
  const wait = options.wait ?? waitUnrefed;
  let last: PairwiseBackfillOutcome | null = null;
  for (const delayMs of options.delaysMs) {
    await wait(delayMs, options.signal);
    if (options.signal?.aborted) {
      return last;
    }
    last = await options.backfill(options.signal);
    if (options.signal?.aborted) {
      return last;
    }
    if (last.failures === 0) {
      return last;
    }
  }
  return last;
}

function waitUnrefed(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(done, ms);
    timer.unref();
    signal?.addEventListener("abort", done, { once: true });
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    }
  });
}

/**
 * The pairwise identity work still running (the boot backfill pass, the retry worker), so shutdown can wait for it
 * before storage closes. `drain` rejects when work outlasts the deadline; a caller then skips the controlled close
 * rather than close storage under a running write.
 */
export class PairwiseWorkTracker {
  private readonly active = new Set<Promise<unknown>>();

  /** Track `work` until it settles; the promise returned is `work`'s own outcome. */
  track<T>(work: Promise<T>): Promise<T> {
    const settled = work.then(
      () => undefined,
      () => undefined
    );
    this.active.add(settled);
    // biome-ignore lint/complexity/noVoid: removal is bookkeeping and cannot fail.
    void settled.then(() => this.active.delete(settled));
    return work;
  }

  /** Settles, and never rejects, once every tracked piece of work has settled, however long that takes. */
  async settled(): Promise<void> {
    while (this.active.size > 0) {
      await Promise.all([...this.active]);
    }
  }

  async drain(timeoutMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`pairwise identity backfill did not stop within ${timeoutMs}ms`)),
        timeoutMs
      );
      timer.unref();
    });
    try {
      while (this.active.size > 0) {
        await Promise.race([Promise.all([...this.active]), deadline]);
      }
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * What a host needs to stop the pairwise identity work and wait for it: the signal the work watches, a way to
 * track each piece of storage work, and `drain`, which aborts and waits (rejecting at the deadline).
 */
export interface PairwiseShutdownHandle {
  readonly signal: AbortSignal;
  /** Asks the work to stop, without waiting. */
  abort(reason?: unknown): void;
  /** Aborts the work, then waits for the work already tracked; rejects when it outlasts `timeoutMs`. */
  drain(timeoutMs: number): Promise<void>;
  /** Settles, and never rejects, once all tracked work has settled; unlike `drain` it has no deadline. */
  settled(): Promise<void>;
  /** Track one piece of storage work until it settles. */
  track<T>(work: Promise<T>): Promise<T>;
}

/**
 * Made before any pairwise storage work starts and handed to the host at once, so a shutdown signal that arrives
 * while the first boot write is running reaches a drain that can wait for it.
 */
export function createPairwiseShutdownHandle(): PairwiseShutdownHandle {
  const controller = new AbortController();
  const tracker = new PairwiseWorkTracker();
  return {
    abort: (reason) => controller.abort(reason),
    drain(timeoutMs) {
      controller.abort("shutdown");
      return tracker.drain(timeoutMs);
    },
    settled: () => tracker.settled(),
    signal: controller.signal,
    track: (work) => tracker.track(work),
  };
}

/** Run the boot's storage work as tracked work, and not at all once shutdown has begun. */
export async function bootPairwiseIdentity(handle: PairwiseShutdownHandle, start: () => Promise<unknown>): Promise<void> {
  if (handle.signal.aborted) {
    return;
  }
  await handle.track(start());
}
