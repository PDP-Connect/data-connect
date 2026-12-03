// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  buildPairwiseInstanceBindings,
  type PairwiseAsIdentityContextSlot,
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
  listOwnerInstances(ownerSubjectId: string): Promise<readonly PairwiseBindingInstance[]>;
  listOwnerSubjects(): Promise<readonly string[]>;
}

type IntrospectionInfo = Record<string, unknown> & { active?: boolean };

type ResolvedGrant = PairwiseGrant & {
  grant_id: string;
  source_declaration: { version: string };
};

export interface PairwiseBindingProducer {
  /** Add `pdpp_instance_bindings` to an active client or owner introspection response. */
  attach(info: IntrospectionInfo): Promise<IntrospectionInfo>;
  /** Record the instance authority every existing instance needs, once per boot. */
  backfill(): Promise<void>;
}

export interface PairwiseBindingProducerOptions {
  /**
   * Told when the boot backfill cannot record one instance's authority; the backfill goes on with the rest. The
   * instance is not lost: a client introspection records its authority again when a grant names it, and until then
   * the missing mapping is a missing binding (the RS answers 403 grant_invalid).
   */
  onBackfillError?: (instance: PairwiseBindingInstance, error: unknown) => void;
}

/**
 * Run the boot backfill after the AS is listening. If it cannot even list the instances, the half-started AS must not
 * stay bound while startup fails, so the listener is closed and the error goes on.
 */
export async function backfillPairwiseBindingsAfterListen(
  producer: Pick<PairwiseBindingProducer, "backfill">,
  closeListener: () => Promise<void>
): Promise<void> {
  try {
    await producer.backfill();
  } catch (error) {
    await closeListener().catch(() => undefined);
    throw error;
  }
}

export function createPairwiseBindingProducer(
  sources: PairwiseBindingSources,
  options: PairwiseBindingProducerOptions = {}
): PairwiseBindingProducer {
  const { context } = sources;

  /**
   * Authority is derived from the instance store and the registered manifest, never from a grant. A grant only
   * names the declaration version it was issued under, and only when its source is still this instance's.
   */
  async function recordAuthority(
    instance: PairwiseBindingInstance,
    grant?: { sourceId: string; version: string }
  ): Promise<void> {
    const declared = await sources.declaredSource(instance.connectorId);
    if (!declared) {
      return;
    }
    await recordPairwiseAsInstanceAuthority({
      canonicalSourceId: declared.sourceId,
      declarationVersion: grant?.sourceId === declared.sourceId ? grant.version : declared.declarationVersion,
      internalInstanceId: instance.connectorInstanceId,
      subjectId: instance.ownerSubjectId,
    });
  }

  async function clientBindings(info: IntrospectionInfo): Promise<readonly PairwiseInstanceBinding[]> {
    const grant = info.grant as ResolvedGrant;
    const subjectId = info.subject_id as string;
    const clientId = info.client_id as string;
    await context.ensureClientSector(clientId);
    const internalIds = new Set(grant.streams.flatMap((stream) => stream.instance_ids ?? []));
    for (const internalId of internalIds) {
      const instance = await sources.getInstance(internalId);
      if (instance?.ownerSubjectId !== subjectId) {
        continue;
      }
      await recordAuthority(instance, { sourceId: grant.source.id, version: grant.source_declaration.version });
    }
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
    for (const instance of await sources.listOwnerInstances(subjectId)) {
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
        // An unprovable mapping is a missing binding: the RS answers 403 grant_invalid.
        if (!(error instanceof PairwiseIdentityContextError)) {
          throw error;
        }
      }
      return info;
    },
    async backfill() {
      for (const ownerSubjectId of await sources.listOwnerSubjects()) {
        for (const instance of await sources.listOwnerInstances(ownerSubjectId)) {
          try {
            await recordAuthority(instance);
          } catch (error) {
            options.onBackfillError?.(instance, error);
          }
        }
      }
    },
  };
}
