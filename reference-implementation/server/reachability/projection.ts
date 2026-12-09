// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type {
  ConsentDisclosures,
  ConfigurationDraft as Draft,
  Fact,
  Observation,
  Configuration as ProviderConfiguration,
  RouteView as Route,
  SetupOperation,
  Candidate as RouteCandidate,
  Action as SetupAction,
} from "@tnunamak/gozar";
import { hasOperationalScope } from "./approvals.ts";

type RuntimeConsentReview = Awaited<ReturnType<typeof import("@tnunamak/gozar").reviewRouteConsent>>;
type ProviderList = Awaited<ReturnType<typeof import("@tnunamak/gozar").listProviders>>;
type ApprovedSetupAction = Extract<ConsentDisclosures, { action: unknown }>["action"];
type SetupPersonCopy = NonNullable<SetupAction["person"]>;

/** A setup step's or input's own words for a person, copied outside the approval. */
function stepPerson(item: { person?: SetupPersonCopy }) {
  const person = item.person;
  return person ? { person: { title: person.title, obtainHelp: person.obtainHelp, fieldLabel: person.fieldLabel } } : {};
}

function consentValue(value: ConsentDisclosures): unknown {
  if (!value || typeof value !== "object") {
    return null;
  }
  if ("action" in value) {
    return { action: projectApprovedSetupAction(value.action) };
  }
  if (!(value.traffic && value.address && value.cost && value.protocols && value.disclosure)) {
    return null;
  }
  return {
    address: {
      conditions: value.address.conditions,
      ports: value.address.ports,
      scope: value.address.scope,
      stability: value.address.stability,
    },
    cost: value.cost.kind === "paid"
      ? { kind: value.cost.kind, summary: value.cost.summary, amount: value.cost.amount, currency: value.cost.currency, period: value.cost.period }
      : { kind: value.cost.kind, summary: value.cost.summary },
    disclosure: disclosure(value.disclosure),
    lifetimes: value.lifetimes,
    ownership: value.ownership,
    protocols: {
      oauthDcr: value.protocols.oauthDcr,
      sse: value.protocols.sse,
      streamableHttp: value.protocols.streamableHttp,
    },
    reach: value.reach,
    supervision: value.supervision,
    traffic: {
      evidenceRef: value.traffic.evidenceRef,
      metadataVisibleTo: value.traffic.metadataVisibleTo,
      providerCanReadPayload: value.traffic.providerCanReadPayload,
      readers: value.traffic.readers,
      tlsTermination: value.traffic.tlsTermination,
    },
    transport: value.transport,
  };
}

// Explicit allowlists at each response boundary. No private object is spread.
export function projectFact(fact: Fact) {
  return {
    affectsConsent: fact.affectsConsent,
    asOf: fact.asOf,
    group: fact.group,
    id: fact.id,
    known: fact.known,
    label: fact.label,
    reason: fact.reason,
    source: fact.source,
    value: fact.known ? fact.value : null,
  };
}
function disclosure(input: SetupAction["disclosure"]) {
  return {
    links: input.links.map((link) => ({ href: link.href, label: link.label, rel: link.rel })),
    revision: input.revision,
    text: input.text,
  };
}
function projectObtainSource(value: string | null | undefined) {
  if (!value) return {};
  const url = URL.parse(value);
  return url?.protocol === "https:" && !url.username && !url.password
    ? { obtainUrl: url.href }
    : { hasRejectedObtainUrl: true };
}

// These are typed library disclosures, not private configuration or stored inputs. Every setup action carries them.
function projectSetupIdentity(action: SetupAction | ApprovedSetupAction) {
  return {
    artifact: action.artifact
      ? {
          architecture: action.artifact.architecture,
          platform: action.artifact.platform,
          sha256: action.artifact.sha256,
          url: action.artifact.url,
        }
      : undefined,
    digest: action.digest,
    disclosure: disclosure(action.disclosure),
    effects: action.effects
      ? {
          networkOrigins: action.effects.networkOrigins,
          requiresPrivilege: action.effects.requiresPrivilege,
          restartRequired: action.effects.restartRequired,
          writes: action.effects.writes,
        }
      : undefined,
    href: action.step?.browser ? undefined : action.href,
    id: action.id,
    inputId: action.inputId,
    kind: action.kind,
    required: action.required,
    valueFormat: action.valueFormat,
  };
}

/**
 * What the action would run and reach: its command, the host it connects to, the port it listens on, and the
 * records, requests and subject it acts on. The approval binds these values, so they reach the page only inside
 * that approval's disclosure (projectApprovedSetupAction), never beside an action that carries none.
 */
function projectOperationalValues(action: SetupAction | ApprovedSetupAction) {
  return {
    command: action.command,
    connect: action.connect ? {
      host: action.connect.host, port: action.connect.port, transport: action.connect.transport,
      hostKeyTrust: action.connect.hostKeyTrust, identity: action.connect.identity,
    } : undefined,
    listen: action.listen ? {
      protocol: action.listen.protocol, transport: action.listen.transport,
      address: action.listen.address, port: action.listen.port,
    } : undefined,
    record: action.record,
    requires: action.requires,
    subject: action.subject,
    uses: action.uses ? {
      permissions: action.uses.permissions, actions: action.uses.actions,
      requests: action.uses.requests?.map(({ method, url }) => ({ method, url })),
    } : undefined,
    valueRange: action.valueRange ? { min: action.valueRange.min, max: action.valueRange.max } : undefined,
  };
}

function projectSetupStep(step: NonNullable<ApprovedSetupAction["step"]>) {
  return {
    actor: step.actor,
    permission: { id: step.permission.id },
    verification: step.verification,
    purpose: step.purpose,
    prerequisites: step.prerequisites,
    options: step.options?.map(({ value }) => ({ value })),
    browser: step.browser ? { expiresAt: step.browser.expiresAt, pollAfterMs: step.browser.pollAfterMs } : undefined,
    resourceHandle: step.resourceHandle,
  };
}

export function projectApprovedSetupAction(action: ApprovedSetupAction) {
  return {
    ...projectSetupIdentity(action),
    ...projectOperationalValues(action),
    step: action.step ? projectSetupStep(action.step) : undefined,
  };
}

export function projectAction(action: SetupAction) {
  const snapshot = action.consent;
  const scope = snapshot?.scope;
  return {
    ...projectSetupIdentity(action),
    consent:
      snapshot && scope?.kind === "setup" && hasOperationalScope(scope)
        ? {
            consentFactsDigest: snapshot.consentFactsDigest,
            disclosures: snapshot.disclosures === undefined ? undefined : consentValue(snapshot.disclosures),
            facts: snapshot.facts?.map(projectFact),
            scope: {
              actionDigest: scope.actionDigest,
              actionId: scope.actionId,
              configurationRevision: scope.configurationRevision,
              disclosureRevision: scope.disclosureRevision,
              draftId: scope.draftId,
              kind: scope.kind,
              operationalScope: scope.operationalScope,
              ...(scope.operation ? { operation: { id: scope.operation.id, revision: scope.operation.revision } } : {}),
              providerId: scope.providerId,
              registryId: scope.registryId,
              scopeId: scope.scopeId,
            },
          }
        : undefined,
    help: action.help,
    instructions: action.instructions,
    label: action.label,
    ...projectObtainSource(action.obtainUrl),
    ...stepPerson(action),
    secretLabel: action.secretLabel,
    step: action.step ? {
      ...projectSetupStep(action.step),
      permission: { id: action.step.permission.id, label: action.step.permission.label },
      options: action.step.options?.map(({ value, label }) => ({ value, label })),
    } : undefined,
    valueLabel: action.valueLabel,
    valuePlaceholder: action.valuePlaceholder,
  };
}
function observation<T>(input: Observation<T>) {
  return input.known ? { known: true as const, value: input.value } : { known: false as const, reason: input.reason };
}
export function projectSetupOperation(operation: SetupOperation) {
  const { scope, evidence } = operation;
  return {
    operationId: operation.operationId,
    revision: operation.revision,
    state: operation.state,
    scope: {
      registryId: scope.registryId, scopeId: scope.scopeId, providerId: scope.providerId,
      configurationRevision: scope.configurationRevision, draftId: scope.draftId,
    },
    evidence: evidence.known ? { known: true as const, value: {
      stepId: evidence.value.stepId, source: evidence.value.source,
      observedAt: evidence.value.observedAt, summary: evidence.value.summary,
    } } : { known: false as const, reason: evidence.reason },
    nextAction: operation.nextAction ? projectAction(operation.nextAction) : null,
    resources: operation.resources.map((resource) => ({
      handle: resource.handle, kind: resource.kind, label: resource.label, ownership: resource.ownership,
      presence: observation(resource.presence), removal: resource.removal,
    })),
  };
}
export function projectConfiguration(config: ProviderConfiguration) {
  const allowed = new Set(config.inputRequirements.filter((field) => !field.secret).map((field) => field.id));
  return {
    actions: config.actions.map(projectAction),
    credentials: Object.fromEntries(
      Object.entries(config.credentials).map(([key, value]) => [key, observation(value)])
    ),
    inputRequirements: config.inputRequirements.map((field) => ({
      actionId: field.actionId,
      help: field.help,
      id: field.id,
      kind: field.kind,
      label: field.label,
      ...projectObtainSource(field.obtainUrl),
      ...stepPerson(field),
      required: field.required,
      secret: field.secret,
      validation: field.validation,
    })),
    revision: config.revision,
    scopeId: config.scopeId,
    values: Object.fromEntries(Object.entries(config.values).filter(([key]) => allowed.has(key))),
  };
}
export function projectDraft(draft: Draft) {
  return {
    ...(draft.detection ? { detection: { checkedAt: draft.detection.checkedAt, fresh: draft.detection.fresh, refreshing: draft.detection.refreshing } } : {}),
    baseRevision: draft.baseRevision,
    configuration: projectConfiguration(draft.configuration),
    draftId: draft.draftId,
    scopeId: draft.scopeId,
  };
}
function routeScope(scope: import("@tnunamak/gozar").RouteConsentScope) {
  return {
    configurationRevision: scope.configurationRevision,
    handleGeneration: scope.handleGeneration,
    kind: scope.kind,
    operationalScope: scope.operationalScope,
    providerId: scope.providerId,
    query: {
      expectedOrigin: scope.query.expectedOrigin,
      reach: scope.query.reach,
      target: scope.query.target,
      transport: scope.query.transport,
      usage:
        scope.query.usage.kind === "attached"
          ? { kind: "attached" as const }
          : scope.query.usage.kind === "session"
            ? { kind: "session" as const, lifetimeMs: scope.query.usage.lifetimeMs }
            : { kind: "durable" as const, routeId: scope.query.usage.routeId },
    },
    registryId: scope.registryId,
    reviewHandle: scope.reviewHandle,
    scopeId: scope.scopeId,
  };
}
export function projectCandidate(candidate: RouteCandidate) {
  return {
    configuration: projectConfiguration(candidate.configuration),
    consent: candidate.consent
      ? {
          consentFactsDigest: candidate.consent.consentFactsDigest,
          disclosures: consentValue(candidate.consent.disclosures),
          facts: candidate.consent.facts.map(projectFact),
          scope: candidate.consent.scope.kind === "route" && hasOperationalScope(candidate.consent.scope) ? routeScope(candidate.consent.scope) : null,
        }
      : null,
    consentFactsDigest: candidate.consentFactsDigest,
    disclosure: disclosure(candidate.disclosure),
    display: {
      description: candidate.display.description,
      label: candidate.display.label,
      needs: candidate.display.needs,
    },
    eligible: candidate.eligible,
    expiresAt: candidate.expiresAt,
    facts: candidate.facts.map(projectFact),
    ownership: candidate.ownership,
    providerId: candidate.providerId,
  };
}
export function projectInventory(list: ProviderList) {
  return {
    catalogRevision: list.catalogRevision,
    observedAt: list.observedAt,
    providers: list.providers.map((provider) => ({
      // Way facts, as the library declares them; the page chooses the words.
      ...(provider.addressStability === undefined ? {} : { addressStability: observation(provider.addressStability) }),
      ...(provider.displayName === undefined ? {} : { displayName: observation(provider.displayName) }),
      ...(provider.needsAccount === undefined ? {} : { needsAccount: observation(provider.needsAccount) }),
      ...(provider.accountFree === undefined ? {} : { accountFree: observation(provider.accountFree) }),
      ...(provider.portInAddress === undefined ? {} : { portInAddress: observation(provider.portInAddress) }),
      ...(provider.portNote === undefined ? {} : { portNote: provider.portNote }),
      ...(provider.person === undefined ? {} : { person: {
        title: observation(provider.person.title),
        line: observation(provider.person.line),
        sentenceName: observation(provider.person.sentenceName),
        reader: observation(provider.person.reader),
      } }),
      ...(provider.offered === undefined ? {} : { offered: {
        ...observation(provider.offered),
        ...(typeof provider.offered.reason === "string" ? { reason: provider.offered.reason } : {}),
      } }),
      availability: Object.fromEntries(
        Object.entries(provider.availability as Record<string, { state: string; reason: string }>).map(
          ([usage, availability]) => [usage, { reason: availability.reason, state: availability.state }]
        )
      ),
      configuration: provider.configuration.known === false ? {
        known: false as const,
        reason: provider.configuration.reason,
        migration: {
          reason: provider.configuration.migration.reason,
          candidates: provider.configuration.migration.candidates.map(candidate => ({
            fromRegistryId: candidate.fromRegistryId,
            draftIds: [...candidate.draftIds],
            unaddressableSetupOperations: candidate.unaddressableSetupOperations ?? 0,
          })),
          ...(provider.configuration.migration.recovery ? { recovery: {
            available: false as const,
            reason: provider.configuration.migration.recovery.reason,
          } } : {}),
        },
      } : { ...projectConfiguration(provider.configuration), known: true as const },
      facts: (provider.facts as Fact[]).map(projectFact),
      ...(provider.detection ? { detection: { checkedAt: provider.detection.checkedAt, fresh: provider.detection.fresh, refreshing: provider.detection.refreshing } } : {}),
      label: provider.label,
      prerequisites: (provider.prerequisites as import("@tnunamak/gozar").Prerequisite[]).map((item) => ({
        id: item.id,
        label: item.label,
        observedAt: item.observedAt,
        remedy: item.remedy ? projectAction(item.remedy as SetupAction) : null,
        state: item.state,
        version: observation(item.version),
      })),
      providerId: provider.providerId,
      reach: provider.reach,
      transport: provider.transport,
    })),
    schemaVersion: list.schemaVersion,
  };
}
// A route cleanup action is the library's advice to its caller (for example "call closeRoute
// again with the retained handle"), not text for the owner. The card offers the app's own retry,
// and an action this app does not know keeps only its id, as a support code.
function projectCleanupAction(action: SetupAction) {
  return {
    id: "retry-route-cleanup",
    label: "Turn off again",
    ...(action.id === "retry-close" ? {} : { supportCode: action.id }),
  };
}

// `journaled` is what the host's own start record says about this exact route: the provider that
// created it and the digest of the facts the owner approved. Null when no verified record exists.
export function projectRoute(
  route: Route,
  journaled?: { providerId: string | null; approvedConsentFactsDigest: string | null } | null,
  presentation?: ReturnType<typeof import("./presentation.ts").routePresentation>
) {
  const proof = route.verification;
  const address = route.properties?.address;
  const { portInAddress, portNote } = address ?? {};
  return {
    presentation,
    actions: route.actions,
    binding: {
      authority: route.binding.authority,
      remedy: route.binding.remedy ? projectAction(route.binding.remedy as SetupAction) : null,
      target: observation(route.binding.target),
    },
    cleanup: {
      nextAction: route.cleanup.nextAction ? projectCleanupAction(route.cleanup.nextAction) : null,
      state: route.cleanup.state,
    },
    expiresAt: observation(route.expiresAt),
    facts: route.facts.map(projectFact),
    handle: { generation: route.handle.generation, id: route.handle.id, kind: route.handle.kind },
    hostConfiguration: {
      target: observation(route.hostConfiguration.target),
      localPort: observation(route.hostConfiguration.localPort),
      bindTarget: observation(route.hostConfiguration.bindTarget),
      origin: observation(route.hostConfiguration.origin),
    },
    operationId: route.operationId,
    providerId: journaled?.providerId ?? null,
    approvedConsentFactsDigest: journaled?.approvedConsentFactsDigest ?? null,
    origin: route.origin,
    ownership: route.ownership,
    ...(portInAddress === undefined && portNote === undefined ? {} : {
      properties: { address: {
        ...(portInAddress === undefined ? {} : { portInAddress }),
        ...(portNote === undefined ? {} : { portNote }),
      } },
    }),
    published: route.published,
    routeState: route.routeState,
    state: route.state,
    verification: {
      checkedAt: proof.checkedAt,
      checks: proof.checks,
      observedAt: proof.observedAt,
      results: proof.results.map((result) => ({ check: result.check, status: result.status })),
      status: proof.status,
      subject: proof.subject
        ? {
            bootId: proof.subject.bootId,
            handleGeneration: proof.subject.handleGeneration,
            instanceId: proof.subject.instanceId,
            origin: proof.subject.origin,
            target: proof.subject.target,
          }
        : null,
      validUntil: observation(proof.validUntil),
      vantage: proof.vantage,
    },
  };
}
export function projectRuntimeReview(review: RuntimeConsentReview) {
  // Approval token stays in the service; the browser approves the digest.
  return {
    consentFactsDigest: review.consentFactsDigest,
    disclosures: consentValue(review.disclosures),
    expiresAt: review.expiresAt,
    facts: review.facts.map(projectFact),
    kind: "route" as const,
    scope: review.scope.kind === "route" && hasOperationalScope(review.scope) ? routeScope(review.scope) : null,
  };
}
