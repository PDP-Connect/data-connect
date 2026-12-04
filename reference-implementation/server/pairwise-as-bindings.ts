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
  type PairwiseGrant,
  PairwiseIdentityContextError,
  type PairwiseInstanceBinding,
  projectPairwiseGrant,
} from "./pairwise-identity.ts";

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
const OWNER_CLIENT_ID = "@owner";

export interface PairwiseBindingInstance {
  connectorId: string;
  connectorInstanceId: string;
  ownerSubjectId: string;
  revokedAt: string | null;
  status: string;
}

export interface PairwiseDeclaredSource {
  declarationVersion: string;
  sourceId: string;
}

export interface PairwiseBindingSources {
  context: PairwiseAsIdentityContextSlot;
  /** The registered manifest's declared source, or null when the connector is not registered. */
  declaredSource(connectorId: string): Promise<PairwiseDeclaredSource | null>;
  getInstance(connectorInstanceId: string): Promise<PairwiseBindingInstance | null>;
  /** Every instance of the person the checked token belongs to. */
  listOwnerInstances(token: IntrospectionInfo): Promise<readonly PairwiseBindingInstance[]>;
  /** Every instance on the install, for the start-up backfill, which is install-wide on purpose. */
  listAllInstances(): Promise<readonly PairwiseBindingInstance[]>;
}

type IntrospectionInfo = Record<string, unknown> & { active?: boolean };

type ResolvedGrant = PairwiseGrant & {
  grant_id: string;
  source_declaration: { version: string };
};

export interface PairwiseBindingProducer {
  /**
   * Add `pdpp_instance_bindings` to an active client or owner introspection response. It never fails the
   * introspection: when the bindings cannot be built, for any reason, the answer comes back as it was given and
   * `onAttachError` is told. The resource side reads absent bindings as `grant_invalid`.
   */
  attach(info: IntrospectionInfo): Promise<IntrospectionInfo>;
  /** Record the instance authority every existing instance needs, once per boot. */
  backfill(): Promise<void>;
}

export interface PairwiseBindingProducerOptions {
  /**
   * Told when the boot backfill cannot record one instance's authority; the backfill goes on with the rest. The
   * instance is not lost: once `attach` is wired into token checks, a client check records its authority again when
   * a grant names it, and until then the missing mapping is a missing binding (the RS answers 403 grant_invalid).
   */
  onBackfillError?: (instance: PairwiseBindingInstance, error: unknown) => void;
  /** Told when `attach` could not build the bindings and returned the answer unchanged. */
  onAttachError?: (info: IntrospectionInfo, error: unknown) => void;
}

export function createPairwiseBindingProducer(
  sources: PairwiseBindingSources,
  options: PairwiseBindingProducerOptions = {}
): PairwiseBindingProducer {
  const { context } = sources;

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
    grant?: { sourceId: string; version: string }
  ): Promise<void> {
    const declared = await sources.declaredSource(instance.connectorId);
    if (!declared) {
      return;
    }
    const declarationVersion = grant?.sourceId === declared.sourceId ? grant.version : declared.declarationVersion;
    const retained = await readPairwiseAsInstanceAuthority(
      instance.connectorInstanceId,
      instance.ownerSubjectId,
      declarationVersion
    );
    if (retained) {
      if (retained.canonicalSourceId !== declared.sourceId) {
        throw new PairwiseIdentityContextError("Retained instance source authority conflicts with accepted declaration");
      }
      return;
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
      const winner = await readPairwiseAsInstanceAuthority(
        instance.connectorInstanceId,
        instance.ownerSubjectId,
        declarationVersion
      );
      if (winner?.canonicalSourceId !== declared.sourceId) {
        throw error;
      }
    }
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
      const instance = await sources.getInstance(internalId);
      if (instance?.ownerSubjectId !== subjectId) {
        continue;
      }
      await recordAuthority(instance, { sourceId: grant.source.id, version: grant.source_declaration.version });
    }
  }

  async function clientBindings(info: IntrospectionInfo): Promise<readonly PairwiseInstanceBinding[]> {
    const grant = info.grant as ResolvedGrant;
    const subjectId = info.subject_id as string;
    const clientId = info.client_id as string;
    await context.ensureClientSector(clientId);
    await repairAuthorityForGrant(info);
    const projected = await projectPairwiseGrant(grant, subjectId, context);
    return buildPairwiseInstanceBindings({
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
  }

  async function ownerBindings(info: IntrospectionInfo): Promise<readonly PairwiseInstanceBinding[]> {
    const subjectId = info.subject_id as string;
    const clientSector = context.resolveClientSector(OWNER_CLIENT_ID);
    const bindings: PairwiseInstanceBinding[] = [];
    for (const instance of await sources.listOwnerInstances(info)) {
      if (instance.status !== "active" || instance.revokedAt !== null) {
        continue;
      }
      const declared = await sources.declaredSource(instance.connectorId);
      if (!declared) {
        continue;
      }
      bindings.push({
        instance_id: await getPairwiseV1Handle({
          clientId: OWNER_CLIENT_ID,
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
    }
    return bindings;
  }

  return {
    async attach(info) {
      if (info.active !== true) {
        return info;
      }
      try {
        if (info.pdpp_token_kind === "client") {
          return { ...info, pdpp_instance_bindings: await clientBindings(info) };
        }
        if (info.pdpp_token_kind === "owner") {
          return { ...info, pdpp_instance_bindings: await ownerBindings(info) };
        }
      } catch (error) {
        // An unprovable mapping, or a storage error while proving it, is a missing binding: the RS answers 403
        // grant_invalid, and the introspection itself is not made to fail.
        options.onAttachError?.(info, error);
      }
      return info;
    },
    async backfill() {
      for (const instance of await sources.listAllInstances()) {
        try {
          await recordAuthority(instance);
        } catch (error) {
          options.onBackfillError?.(instance, error);
        }
      }
    },
  };
}
