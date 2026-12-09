// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import type {
  ConsentDisclosures,
  ConfigurationDraft as Draft,
  Fact,
  Observation,
  Configuration as ProviderConfiguration,
  ProviderInventory,
  RouteView as Route,
  SetupOperation,
  Candidate as RouteCandidate,
  Action as SetupAction,
} from "@tnunamak/gozar";

type RuntimeConsentReview = Awaited<ReturnType<typeof import("@tnunamak/gozar").reviewRouteConsent>>;
type ProviderList = Awaited<ReturnType<typeof import("@tnunamak/gozar").listProviders>>;

// gozar#118 adds these facts. The installed version can still omit them.
type AddressAndAccountFacts = {
  inventory: {
    accountFree?: Observation<boolean>;
    portInAddress?: Observation<boolean>;
    portNote?: string | null;
  };
  address: {
    portInAddress?: boolean | null;
    portNote?: string | null;
  };
};
type OptionalWayFacts = "addressStability" | "displayName" | "needsAccount";
/**
 * The words the relay library writes for a person, per way and per setup step, as its next release
 * declares them. They are optional here until the app depends on that release: a row without them
 * is sent without them, and the page then lists nothing for that way rather than guessing.
 */
type PersonWordFacts = {
  inventory: {
    person?: {
      title: Observation<string>;
      line: Observation<string>;
      sentenceName: Observation<string>;
      reader: Observation<string>;
    };
    offered?: Observation<boolean>;
  };
  step: { person?: { title: string; obtainHelp: string | null; fieldLabel: string | null } };
};
type InventoryProvider = Omit<ProviderInventory, OptionalWayFacts> &
  Partial<Pick<ProviderInventory, OptionalWayFacts>> & AddressAndAccountFacts["inventory"] & PersonWordFacts["inventory"];

/** A setup step's or input's own words for a person, copied field by field; absent when the library sent none. */
function stepPerson<T extends object>(item: T) {
  const person = (item as T & PersonWordFacts["step"]).person;
  return person ? { person: { title: person.title, obtainHelp: person.obtainHelp, fieldLabel: person.fieldLabel } } : {};
}

function consentValue(value: ConsentDisclosures): unknown {
  if (!value || typeof value !== "object") {
    return null;
  }
  if ("action" in value) {
    return { action: projectAction(value.action) };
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

export function projectAction(action: SetupAction) {
  const snapshot = action.consent;
  const scope = snapshot?.scope;
  return {
    artifact: action.artifact
      ? {
          architecture: action.artifact.architecture,
          platform: action.artifact.platform,
          sha256: action.artifact.sha256,
          url: action.artifact.url,
        }
      : undefined,
    consent:
      snapshot && scope?.kind === "setup"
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
              ...(scope.operation ? { operation: { id: scope.operation.id, revision: scope.operation.revision } } : {}),
              providerId: scope.providerId,
              registryId: scope.registryId,
              scopeId: scope.scopeId,
            },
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
    help: action.help,
    href: action.step?.browser ? undefined : action.href,
    id: action.id,
    inputId: action.inputId,
    instructions: action.instructions,
    kind: action.kind,
    label: action.label,
    ...projectObtainSource(action.obtainUrl),
    ...stepPerson(action),
    required: action.required,
    secretLabel: action.secretLabel,
    step: action.step ? {
      actor: action.step.actor,
      permission: { id: action.step.permission.id, label: action.step.permission.label },
      verification: action.step.verification,
      purpose: action.step.purpose,
      prerequisites: action.step.prerequisites,
      options: action.step.options?.map(({ value, label }) => ({ value, label })),
      browser: action.step.browser ? {
        expiresAt: action.step.browser.expiresAt, pollAfterMs: action.step.browser.pollAfterMs,
      } : undefined,
      resourceHandle: action.step.resourceHandle,
    } : undefined,
    valueFormat: action.valueFormat,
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
          scope: candidate.consent.scope.kind === "route" ? routeScope(candidate.consent.scope) : null,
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
export function projectInventory(list: Omit<ProviderList, "providers"> & { providers: InventoryProvider[] }) {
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
      ...(provider.offered === undefined ? {} : { offered: observation(provider.offered) }),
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
  const address: (Route["properties"]["address"] & AddressAndAccountFacts["address"]) | undefined = route.properties?.address;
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
    scope: review.scope.kind === "route" ? routeScope(review.scope) : null,
  };
}
