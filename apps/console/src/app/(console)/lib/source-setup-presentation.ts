// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Owner-safe presentation of a connector catalog entry's setup disposition.
 *
 * This is the single source of truth for how a setup-plan disposition becomes
 * owner-facing copy: one status label + tone, one short guidance line, one
 * primary next action, and the picker sort rank. Both the Sources "Add source"
 * catalog (first-account setup) and the Sources page's per-source add-account
 * projection (adding ANOTHER account to a source that already has data) consume
 * it, so the two surfaces can never drift into two different vocabularies for
 * the same disposition.
 *
 * It introduces NO new classification truth — `disposition` already comes from
 * the shared reference setup planner via `buildConnectorCatalog`. This module
 * only maps that disposition to owner-safe words and a route.
 *
 * Phase 0 guardrails encoded here: source cards never preview shell commands,
 * never reference monorepo paths or unpublished CLI subcommands, never use an
 * inert-tracking primary label, and never use per-account deployment-variable
 * copy. The labels are the owner-facing vocabulary from
 * `owner-journey-slvp-realignment-plan-2026-06-10.md`.
 */

import { isAddInstallTarget, isAddInstallTier } from "../../../../../../reference-implementation/server/connector-install/add-install-policy.ts";
import { type ConnectorCatalogEntry, isExperimentalEntry, isOwnerActionableEntry } from "./connection-catalog.ts";
import {
  type ConnectorInstallActivationState,
  type ConnectorInstallLifecycle,
  type ConnectorInstallRowModel,
  connectorInstallRowModel,
} from "./connector-install-presentation.ts";

export interface SourceSetupStatus {
  /** One short owner-facing exception label; supported is the implied default. */
  label: string | null;
  /** Plain-language explanation for an exception label, exposed as a tooltip. */
  description: string;
  /** Tailwind classes for the badge tone. */
  tone: string;
}

export interface SourceSetupAction {
  href: string;
  label: string;
}

export function publicTierLabel(tier: ConnectorCatalogEntry["publicTier"]): string {
  if (tier === "unknown") {
    return "Tier not declared";
  }
  return tier === "development" ? "In development" : tier.charAt(0).toUpperCase() + tier.slice(1);
}

/**
 * Owner context projected from manifest setup/capability metadata. The
 * fallback is intentionally setup-modality based: it keeps provider auth
 * distinct from file import without naming a connector or claiming a new
 * protocol behavior.
 */
export function sourceSetupContext(entry: ConnectorCatalogEntry): string | null {
  if (entry.setupHelpText) {
    return entry.setupHelpText;
  }
  if (entry.setupModality === "provider_authorization") {
    return (
      entry.refreshPolicyRationale ??
      "This source uses provider authorization, not a file import. Provider app settings must be configured on the instance before an owner can authorize an account."
    );
  }
  return entry.setupDescription;
}

/**
 * A browser-bound connector whose manifest also declares static-secret
 * capture: the dashboard's browser-session page is a real, dedicated setup
 * path for these regardless of whether the
 * connector has cleared the separate manual-browser-collector proof roster
 * that `owner_actionable` is gated on server-side. That roster answers "has a human proven this exact
 * connector's live collection," a fact orthogonal to "does this dashboard
 * have a setup path for it" -- so this predicate, not `isOwnerActionableEntry`,
 * is what a row's setup-path fact must key on.
 */
export function browserBoundWithStoredCredentials(entry: ConnectorCatalogEntry): boolean {
  return entry.modality === "browser_bound" && entry.setupModality === "static_secret";
}

/**
 * Whether THIS dashboard has a working setup path for `entry`, independent
 * of whether that path has been proven against a live account yet. A
 * `static_secret_connect` disposition on a browser-bound connector always
 * resolves to the browser-session page (`browserBoundWithStoredCredentials`)
 * regardless of live-proof status -- see the reference planner's own comment
 * in `buildStaticSecretSetupPlan` for why that disposition is deliberately
 * not remapped to `static_secret_experimental` for browser-bound connectors.
 * Folding that case into `isUnavailableSetupEntry` would say "not available
 * on this platform" for a connector this dashboard can, in fact, walk an
 * owner through today.
 */
export function hasDashboardSetupPath(entry: ConnectorCatalogEntry): boolean {
  return entry.disposition === "static_secret_connect" && browserBoundWithStoredCredentials(entry);
}

function isUnavailableSetupEntry(entry: ConnectorCatalogEntry): boolean {
  return (
    !isOwnerActionableEntry(entry) &&
    !hasDashboardSetupPath(entry) &&
    entry.disposition !== "provider_auth_deployment_blocked" &&
    entry.disposition !== "provider_auth_proof_gated" &&
    entry.disposition !== "manual_upload_pending" &&
    !isExperimentalEntry(entry)
  );
}

/**
 * Whether adding a new account for this disposition is self-service today.
 *
 * `self_service` — the owner can add an account now from a shipped surface
 *   (static-secret capture form, local-collector enrollment, browser-session
 *   connect-account flow).
 * `packaged_path_pending` — supported-direction source whose in-dashboard add
 *   path is still being productized (browser-bound or manual-upload pending).
 *   Existing data keeps working; this is honest about add-new, never demotion
 *   copy.
 * `deployment_prerequisite` — add-new is blocked on instance-level provider
 *   app config, not a per-account step.
 * `experimental_opt_in` — a real setup path exists, but no owner has completed
 *   a live proof run yet. Requires an explicit owner opt-in; never shown in
 *   the normal self-service list.
 * `not_self_service` — no shipped owner add path yet (proof-gated / unsupported
 *   / unknown). Visible so it never reads as omission.
 */
export type AddAccountSupport =
  | "self_service"
  | "packaged_path_pending"
  | "deployment_prerequisite"
  | "experimental_opt_in"
  | "not_self_service";

export type SourceSetupAvailability =
  | "available_now"
  | "requires_server_setup"
  | "experimental_opt_in"
  | "not_available_here";

/** Owner-facing picker order: actionable dispositions first, unsupported last. */
export function sourceSetupRank(entry: ConnectorCatalogEntry): number {
  // Entries with no account-setup path sort last, whatever their package state:
  // installing a package never creates a setup path.
  if (sourceSetupRowIsUnavailable(entry)) {
    return 10;
  }
  if (isUnavailableSetupEntry(entry)) {
    return 8;
  }
  switch (entry.disposition) {
    case "local_collector_enroll":
      return 0;
    case "static_secret_connect":
      return 1;
    case "browser_collector_manual":
      return 2;
    case "manual_upload_connect":
      return 3;
    case "manual_upload_pending":
      return 4;
    case "provider_auth_connect":
      return 5;
    case "provider_auth_deployment_blocked":
      return 6;
    case "browser_bound_runbook":
    case "local_collector_unproven":
    case "provider_auth_proof_gated":
      return 7;
    case "static_secret_experimental":
      return 9;
    case "api_network_unsupported":
    case "unknown_unsupported":
      return 8;
    default:
      return 9;
  }
}

/**
 * A browser connector's account setup comes from its package. A manifest-only
 * entry (the page builds it before the reference has a template, so it has
 * neither a verdict nor a `registrationStatus`) awaits its package, and so does
 * an entry whose verdict is `install` or `repair`; the server then decides
 * whether the connector can run. Any other verdict says installing cannot help.
 * An entry with a `registrationStatus` but no verdict (a server that predates
 * the readiness endpoint) keeps the disposition's answer. Only an offered tier
 * qualifies: a development or undeclared tier is never an add offer.
 */
function browserSetupAwaitsPackage(entry: ConnectorCatalogEntry): boolean {
  if (entry.modality !== "browser_bound" || !isAddInstallTier(entry.publicTier)) {
    return false;
  }
  if (entry.readiness) {
    return entry.readiness.action === "install" || entry.readiness.action === "repair";
  }
  return entry.registrationStatus === undefined;
}

/**
 * Whether account setup has no action for this disposition and tier, and no
 * package step can create one. For most dispositions installing a package makes
 * an existing setup path reachable but never creates one, so an entry for which
 * this is true is not installable either. A browser connector is the exception:
 * see {@link browserSetupAwaitsPackage}. Entries without a `registrationStatus`
 * (manifest-only entries, the ones that precede their package) are judged on
 * disposition and tier alone, except for that case.
 */
export function sourceSetupRowIsUnavailable(entry: ConnectorCatalogEntry): boolean {
  return sourceSetupAction(entry) === null && !browserSetupAwaitsPackage(entry);
}

/** The owner-facing status label + tone for first-account setup. */
export function sourceSetupStatus(entry: ConnectorCatalogEntry): SourceSetupStatus {
  if (entry.deploymentReadiness.state === "unchecked") {
    return {
      description: "Couldn't check this source's setup. Try again.",
      label: "Couldn't check setup",
      tone: "border-border bg-muted/30 text-muted-foreground",
    };
  }
  if (entry.publicTier === "development") {
    // The tier says how much live-account proof exists. Whether the owner can
    // act now is the server's readiness verdict, shown separately.
    return {
      description: "This connector has a setup path, but it has not completed live-account validation.",
      label: publicTierLabel(entry.publicTier),
      tone: "border-border bg-muted/30 text-muted-foreground",
    };
  }
  if (entry.publicTier === "preview") {
    return {
      description: "This setup path is implemented but has not completed live validation. Use non-critical data.",
      label: publicTierLabel(entry.publicTier),
      tone: "border-[color:var(--warning)]/30 bg-status-warning-bg text-status-warning-fg",
    };
  }
  if (isUnavailableSetupEntry(entry)) {
    return {
      description: "This dashboard cannot offer a working setup path for this connector yet.",
      label: "Not available here",
      tone: "border-border bg-muted/30 text-muted-foreground",
    };
  }
  // hasDashboardSetupPath entries that are NOT yet owner-actionable have a
  // real browser-session page but have not cleared the separate live-proof
  // roster -- the same honest "implemented, not yet live-validated" fact
  // `static_secret_experimental` names elsewhere, so this reuses that exact
  // label/tone rather than either "Ready to set up" (overclaiming proof this
  // connector does not have yet) or "Not available here" (denying the setup
  // path this row is about to render).
  if (hasDashboardSetupPath(entry) && !isOwnerActionableEntry(entry)) {
    return {
      description: "This connector has a browser-session setup path, but it has not completed live-account validation.",
      label: "Preview",
      tone: "border-[color:var(--warning)]/30 bg-status-warning-bg text-status-warning-fg",
    };
  }
  if (browserBoundWithStoredCredentials(entry)) {
    return {
      description: "Ready to set up from this page.",
      label: null,
      tone: "border-[color:var(--success)]/30 bg-status-success-bg text-status-success-fg",
    };
  }
  switch (entry.disposition) {
    case "local_collector_enroll":
      return {
        description: "Ready to set up from this page.",
        label: null,
        tone: "border-[color:var(--success)]/30 bg-status-success-bg text-status-success-fg",
      };
    case "browser_collector_manual":
      return {
        description: "Ready to set up from this page.",
        label: null,
        tone: "border-[color:var(--success)]/30 bg-status-success-bg text-status-success-fg",
      };
    case "static_secret_connect":
      return {
        description: "Ready to set up from this page.",
        label: null,
        tone: "border-[color:var(--success)]/30 bg-status-success-bg text-status-success-fg",
      };
    case "manual_upload_connect":
      return {
        description: "Ready to set up from this page.",
        label: null,
        tone: "border-[color:var(--success)]/30 bg-status-success-bg text-status-success-fg",
      };
    case "provider_auth_connect":
      return {
        description: "Ready to set up from this page.",
        label: null,
        tone: "border-[color:var(--success)]/30 bg-status-success-bg text-status-success-fg",
      };
    case "static_secret_experimental":
      return {
        description: "This credential setup path is available for testing, but it has not completed live validation.",
        label: "Preview",
        tone: "border-[color:var(--warning)]/30 bg-status-warning-bg text-status-warning-fg",
      };
    case "manual_upload_pending":
      return {
        description: "The connector is known, but file import is not available from this dashboard yet.",
        label: "Import not available yet",
        tone: "border-[color:var(--warning)]/30 bg-status-warning-bg text-status-warning-fg",
      };
    case "provider_auth_deployment_blocked":
      return {
        description: "Configure the instance-level provider settings before adding this connector.",
        label: "Server setup required",
        tone: "border-[color:var(--warning)]/30 bg-status-warning-bg text-status-warning-fg",
      };
    case "browser_bound_runbook":
      return {
        description: "This connector needs a browser setup path that this dashboard does not offer yet.",
        label: "Browser setup not available yet",
        tone: "border-[color:var(--warning)]/30 bg-status-warning-bg text-status-warning-fg",
      };
    case "local_collector_unproven":
    case "provider_auth_proof_gated":
      // Existing data keeps working; there is just no shipped owner add path.
      return {
        description: "This connector has no proven setup path in this dashboard yet.",
        label: "Not available here",
        tone: "border-border bg-muted/30 text-muted-foreground",
      };
    case "api_network_unsupported":
      return {
        description: "This connector has no setup path in this dashboard yet.",
        label: "Not available here",
        tone: "border-border bg-muted/30 text-muted-foreground",
      };
    default:
      // unknown_unsupported and any future unclassified disposition.
      return {
        description: "This connector has no setup path in this dashboard yet.",
        label: "Not available here",
        tone: "border-border bg-muted/30 text-muted-foreground",
      };
  }
}

/**
 * Guidance for an entry whose disposition this dashboard does not recognize.
 *
 * "Not available here" must never be a dead end: an owner reading it learns
 * nothing about where to act. This says the one honest thing — the reference
 * described this source in a way this dashboard cannot classify — and then
 * hands over every concrete lead the entry actually carries:
 *
 *   - real deployment blockers, named exactly as the shipped
 *     `provider_auth_deployment_blocked` copy names them, so an operator can set
 *     those settings where the instance runs;
 *   - the operator runbook path when the manifest declares one;
 *   - otherwise the specific pair of facts (`connectorKey`, `disposition`) an
 *     operator needs to identify the mismatch, plus where to look.
 *
 * `sourceSetupContext` still renders the modality/description line beside this,
 * and `externalDocs` links still render, so provider documentation is reachable
 * even when nothing here can be named.
 */
function unclassifiedSetupGuidance(entry: ConnectorCatalogEntry): string {
  const blockers = entry.deploymentReadiness.blockers.map((blocker) => blocker.label || blocker.key).filter(Boolean);
  if (blockers.length > 0) {
    return `This source is waiting on server settings: ${blockers.join(", ")}. Set them as environment variables where this instance runs, then restart the server — the source becomes available here automatically once its settings are present.`;
  }
  if (entry.runbookPath) {
    return `This dashboard does not recognize this source's setup path (${entry.connectorKey}), so it cannot offer an add flow. An operator can follow this source's runbook at ${entry.runbookPath} on the machine running this instance.`;
  }
  return `This dashboard does not recognize this source's setup path, so it cannot offer an add flow yet. Nothing is wrong with your data — existing syncs keep working. An operator can check this instance's connector manifest for '${entry.connectorKey}' (reported setup state '${entry.disposition}') and upgrade the instance, or report it so the setup path can be added.`;
}

/**
 * Dispositions this module classifies deliberately. Each has its own `case`
 * below, so a member of this set keeps its specific copy even though the broad
 * {@link isUnavailableSetupEntry} predicate also matches it. Anything OUTSIDE
 * this set that reaches an unavailable branch is by definition unrecognized,
 * and gets the actionable unclassified guidance instead of a flat refusal.
 */
const CLASSIFIED_UNAVAILABLE_DISPOSITIONS = new Set([
  "api_network_unsupported",
  "browser_bound_runbook",
  "local_collector_unproven",
  "provider_auth_proof_gated",
]);

/**
 * Dispositions `sourceSetupAction`'s switch resolves to a real link. A real
 * (non-scaffold) Development entry is only ever offered a self-test action,
 * and keeps its disposition's normal guidance copy (never the generic
 * Development fallback below), when its disposition is one of these --
 * exactly the set a Preview or Supported entry with the same disposition
 * would also get. Any disposition outside this set (proof-gated,
 * deployment-blocked, unknown, etc.) has no safe action to offer regardless
 * of tier.
 */
const DEVELOPMENT_SELF_TEST_DISPOSITIONS = new Set<ConnectorCatalogEntry["disposition"]>([
  "local_collector_enroll",
  "static_secret_connect",
  "static_secret_experimental",
  "manual_upload_connect",
  "browser_collector_manual",
  "provider_auth_connect",
]);

function isDevelopmentSelfTestDisposition(disposition: ConnectorCatalogEntry["disposition"]): boolean {
  return DEVELOPMENT_SELF_TEST_DISPOSITIONS.has(disposition);
}

/**
 * Fallback guidance for a Development entry with no self-test action and no
 * useful disposition-specific copy of its own (an unrecognized/proof-gated/
 * unproven disposition, the same set that would otherwise reach
 * `unclassifiedSetupGuidance`'s generic "this dashboard does not recognize
 * this source" text). A Development connector IS recognized -- it is just
 * unproven or unimplemented -- so this names that honestly instead.
 */
function developmentFallbackGuidance(entry: ConnectorCatalogEntry): string {
  // A deployment-blocked entry needs the exact missing settings named, not a
  // generic "unproven" note -- that fact is more actionable than anything
  // else this branch could say, and it holds regardless of tier.
  if (entry.disposition === "provider_auth_deployment_blocked") {
    return `In development: also waiting on server settings: ${entry.deploymentReadiness.blockers
      .map((blocker) => blocker.label || blocker.key)
      .join(", ")}.`;
  }
  const note = entry.listingNote ?? entry.refreshPolicyRationale ?? entry.setupDescription;
  const base =
    "In development: this connector's setup path is implemented, but no live run against a real account has proven it yet.";
  return note ? `${base} ${note}` : `${base} Test it with non-critical data.`;
}

/** One short owner-facing guidance line for first-account setup. */
export function sourceSetupGuidance(entry: ConnectorCatalogEntry): string {
  if (entry.deploymentReadiness.state === "unchecked") {
    return "Couldn't check this source's setup. Try again.";
  }
  // A self-testable Development entry (real, non-scaffold, disposition in
  // the self-test allowlist) keeps the normal disposition-specific copy
  // below -- the same text a Preview/Supported entry with that disposition
  // gets -- because it correctly describes the self-test action this entry
  // actually renders. Every OTHER Development entry gets the honest
  // Development fallback here instead: a KNOWN scaffold always does (its own
  // "nothing to test yet" fact must never be shadowed by a disposition case
  // written for a non-development context, e.g. `browser_bound_runbook`'s
  // "cannot start a new account from here yet", which sounds like a proven
  // connector waiting on a feature rather than one with no collection code
  // at all); a real entry with no safe action does too, so it never falls
  // into the unclassified-disposition dead-end copy just below.
  if (entry.publicTier === "development" && !isDevelopmentSelfTestDisposition(entry.disposition)) {
    return developmentFallbackGuidance(entry);
  }
  if (isUnavailableSetupEntry(entry) && !CLASSIFIED_UNAVAILABLE_DISPOSITIONS.has(entry.disposition)) {
    return unclassifiedSetupGuidance(entry);
  }
  if (browserBoundWithStoredCredentials(entry)) {
    return "Enter this source's sign-in details when requested. Complete one-time codes, passkeys, and other human steps in the secure browser. Automatic reconnection is not guaranteed.";
  }
  switch (entry.disposition) {
    case "local_collector_enroll":
      return "Set up the local collector on the machine that has this data. Repeat setup to add another device or account.";
    case "browser_collector_manual":
      return "Connect a new account in a secure browser. Add an optional source label to distinguish it later; to reconnect an existing source, go back to Sources and open its reconnect flow.";
    case "static_secret_connect":
      return "Enter the required provider credential in the protected setup form. Submit again to add another account.";
    case "manual_upload_connect":
      return "Upload an owner-exported file. Reuse an existing source for another export from the same identity; create a new source only for a different account, profile, device, or source identity.";
    case "provider_auth_connect":
      return "Authorize this provider account in the provider's browser. The connection activates after authorization and account inventory succeed.";
    case "manual_upload_pending":
      return "This source accepts an owner-provided file, but file import is not available in this dashboard yet.";
    case "provider_auth_deployment_blocked":
      return `Finish the server setup first: ${entry.deploymentReadiness.blockers
        .map((blocker) => blocker.label || blocker.key)
        .join(", ")}.`;
    case "static_secret_experimental":
      return "Preview: this setup path has not completed live validation. Test it with non-critical data.";
    case "browser_bound_runbook":
      return "This source can collect through a logged-in browser, but this dashboard cannot start a new account from here yet.";
    case "local_collector_unproven":
      return "This source needs to be set up for syncing on your computer before it can start from this dashboard.";
    case "provider_auth_proof_gated":
      return "Server setup is complete, but this provider's owner authorization flow has not yet completed live validation with a real provider account. Provider authorization is not available here yet.";
    case "api_network_unsupported":
      // A KNOWN reason, not an unclassified one: this provider exposes no
      // owner-reachable collection path, so name that rather than implying a
      // setup step exists somewhere.
      return "This source cannot sync here because it offers no supported way to get your records. Nothing to set up here; provider documentation below explains what the provider does offer.";
    default:
      // Any future unclassified disposition: never a blank wall, and never a
      // dead end. Name what is unknown and who can act on it.
      return unclassifiedSetupGuidance(entry);
  }
}

/** The primary next action for first-account setup, or null when none exists. */
export function sourceSetupAction(entry: ConnectorCatalogEntry): SourceSetupAction | null {
  if (entry.deploymentReadiness.state === "unchecked") {
    return null;
  }
  if (entry.publicTier === "development") {
    // A Development entry falls through to the same disposition switch below,
    // so it gets the exact action a Preview entry with the same disposition
    // would get. The server decides the disposition from readiness: a connector
    // it cannot run never arrives with a connect disposition.
    if (!isDevelopmentSelfTestDisposition(entry.disposition)) {
      return null;
    }
  } else if (!(isOwnerActionableEntry(entry) || isExperimentalEntry(entry) || hasDashboardSetupPath(entry))) {
    return null;
  }
  // Browser-bound connectors that also declare credential capture still start
  // from the one browser-session path. Manifest sign-in fields live inside
  // that page rather than becoming a second picker choice.
  if (browserBoundWithStoredCredentials(entry)) {
    return {
      href: `/connect/browser-session/${encodeURIComponent(entry.connectorKey)}`,
      label: "Connect account",
    };
  }
  switch (entry.disposition) {
    case "local_collector_enroll":
      return {
        href: `/device-exporters?connector=${encodeURIComponent(entry.enrollmentKey ?? entry.connectorKey)}`,
        label: "Set up collector",
      };
    case "static_secret_connect":
      return {
        href: `/connect/static-secret/${encodeURIComponent(entry.connectorKey)}`,
        label: "Add account",
      };
    case "static_secret_experimental":
      return {
        href: `/connect/static-secret/${encodeURIComponent(entry.connectorKey)}`,
        label: "Add account",
      };
    case "manual_upload_connect":
      return {
        href: `/connect/manual-upload/${encodeURIComponent(entry.connectorKey)}`,
        label: "Import file",
      };
    case "browser_collector_manual":
      return {
        href: `/connect/browser-session/${encodeURIComponent(entry.enrollmentKey ?? entry.connectorKey)}`,
        label: "Connect account",
      };
    case "provider_auth_connect":
      return {
        href: `/connect/provider-auth/${encodeURIComponent(entry.connectorKey)}`,
        label: "Authorize account",
      };
    default:
      return null;
  }
}

/**
 * The setup action a catalog card renders, given the connector's package state
 * (`null` when the install route is not available on this server). Every setup
 * route reads the registered manifest from the reference, so a connector that is
 * neither registered nor in the package catalog has no working action: its
 * setup page answers 404.
 */
export function sourceSetupCardAction(
  entry: ConnectorCatalogEntry,
  packageState: ConnectorInstallActivationState | null,
  packageAvailabilityUnknown: boolean
): SourceSetupAction | null {
  if (sourceSetupRowIsUnavailable(entry) || packageAvailabilityUnknown || packageState === "not_installed") {
    return null;
  }
  // `packageState` is non-null only when the install catalog has facts for this
  // connector. Such an entry gets its setup routes once the reference has
  // registered it: right after install it is not registered yet and its setup
  // page answers 404. An entry with no package facts (`packageState === null`)
  // is not gated: manifest-only entries carry no `registrationStatus`, and
  // their setup routes are judged by disposition alone.
  if (packageState !== null && entry.registrationStatus !== "registered") {
    return null;
  }
  return sourceSetupAction(entry);
}

export interface SourceSetupCardModel {
  installModel: ConnectorInstallRowModel | null;
  /** The disposition/tier offers no account-setup path, so no package action is offered either. */
  noSetupPath: boolean;
  packageAvailabilityUnknown: boolean;
  packageNeedsInstall: boolean;
  /** Package installed, setup path exists, but the reference has not registered the connector yet. */
  registrationPending: boolean;
  setupAction: SourceSetupAction | null;
  setupAwaitsPackage: boolean;
  unavailable: boolean;
}

/** One card decision shared by the package column and the catalog grouping. */
export function sourceSetupCardModel(
  entry: ConnectorCatalogEntry,
  lifecycle: ConnectorInstallLifecycle | null,
  catalogTransientlyUnavailable: boolean
): SourceSetupCardModel {
  // No setup path means no reason to install: the package could never be used.
  //
  // A local collector's proof is a claim in its installed
  // manifest. An entry that is not registered yet is built from the package
  // listing alone, which carries no claim, so its disposition reads "unproven"
  // only because nothing has been installed to prove it. Hiding the install
  // action for it would leave no way to ever register it. Install stays
  // offered, and the claim is judged from the manifest once it is registered.
  //
  // Because the listing carries no proof claim, install-before-proof is
  // allowed only for supported/preview packages: a development package whose
  // manifest proves nothing would be installed and then refused. Replace this
  // tier check with a proof field from the signed catalog when one exists.
  //
  // File and key forms need declarations from the full manifest. Browser
  // setup likewise needs the server's verdict on the installed artifact.
  const target = lifecycle?.catalog;
  const declaredFileSetup = entry.disposition === "manual_upload_pending" && target?.setup_modality === "manual_or_upload";
  const declaredKeySetup = entry.disposition === "api_network_unsupported" && target?.setup_modality === "static_secret";
  const tier = target?.tier ?? lifecycle?.installed?.tier ?? entry.publicTier;
  const setupAwaitsPackage =
    Boolean(target || lifecycle?.installed) &&
    isAddInstallTier(entry.publicTier) &&
    isAddInstallTier(tier) &&
    (browserSetupAwaitsPackage(entry) ||
      (entry.registrationStatus !== "registered" &&
        (entry.disposition === "local_collector_unproven" || declaredFileSetup || declaredKeySetup)));
  const noSetupPath = sourceSetupRowIsUnavailable(entry) && !setupAwaitsPackage;
  const installedStateUnknown = lifecycle?.installedStateUnknown === true;
  const packageModel = lifecycle && !noSetupPath && !installedStateUnknown
    ? connectorInstallRowModel(entry, lifecycle)
    : null;
  const installModel = packageModel?.action?.kind === "install" && !isAddInstallTarget(target)
    ? { ...packageModel, action: null }
    : packageModel;
  // A registered setup route (or a manifest-only route with no package offer) has its own evidence.
  // Keep it usable, but do not infer any package action from the missing status list.
  const knownSetupAction = installedStateUnknown && (entry.registrationStatus === "registered" || !target)
    ? sourceSetupCardAction(entry, null, false)
    : null;
  const packageAvailabilityUnknown = !noSetupPath && (installedStateUnknown
    ? knownSetupAction === null
    : catalogTransientlyUnavailable && !lifecycle?.installed);
  const setupAction = knownSetupAction ??
    sourceSetupCardAction(entry, installModel?.activationState ?? null, packageAvailabilityUnknown);
  const packageActionAvailable = !packageAvailabilityUnknown && Boolean(installModel?.action);
  const packageInstalled =
    installModel?.activationState === "active" || installModel?.activationState === "update_available";
  const registrationPending =
    !(packageAvailabilityUnknown || setupAction) &&
    packageInstalled &&
    entry.registrationStatus !== "registered";
  return {
    installModel,
    noSetupPath,
    packageAvailabilityUnknown,
    packageNeedsInstall: packageActionAvailable && installModel?.activationState === "not_installed",
    registrationPending,
    setupAction,
    setupAwaitsPackage,
    unavailable: !(setupAction || packageActionAvailable || packageAvailabilityUnknown || registrationPending),
  };
}

export function sourceSetupSecondaryAction(_entry: ConnectorCatalogEntry): SourceSetupAction | null {
  // Stored credentials are part of the browser-session page. Keep
  // the Add Source catalog to one primary account-connect action so the legacy
  // static-secret route cannot look like an equal setup modality.
  return null;
}

export function sourceSetupAvailability(entry: ConnectorCatalogEntry): SourceSetupAvailability {
  if (entry.publicTier === "development") {
    return "not_available_here";
  }
  if (isUnavailableSetupEntry(entry)) {
    return "not_available_here";
  }
  switch (entry.disposition) {
    case "local_collector_enroll":
    case "static_secret_connect":
    case "manual_upload_connect":
    case "browser_collector_manual":
    case "provider_auth_connect":
      return "available_now";
    case "provider_auth_deployment_blocked":
      return "requires_server_setup";
    case "static_secret_experimental":
      return "experimental_opt_in";
    default:
      return "not_available_here";
  }
}

/**
 * Only runnable actions belong in /sources/add; server-setting and runbook cards do not.
 * Policy: an offer needs a declared `supported` or `preview` tier. A
 * `development` or undeclared (`unknown`) tier is never an offer, so a tier the
 * manifest did not declare fails closed rather than being promoted.
 */
export function isRunnableAddOffer(entry: ConnectorCatalogEntry): boolean {
  const availability = sourceSetupAvailability(entry);
  if (entry.publicTier === "supported") {
    return availability === "available_now";
  }
  // A preview-tier entry is offered when its setup path is genuinely
  // self-service, which is exactly what `available_now` already means: "the
  // owner can add an account now from a shipped surface". The previous
  // condition paired preview with ONLY `experimental_opt_in`, which held until
  // the first preview-tier local-collector connector shipped -- enrollment
  // issues a code the owner redeems on their own machine, so it resolves to
  // `available_now` and matched neither arm. The connector was registered,
  // owner-actionable, and invisible on /sources/add.
  //
  // Keyed on availability rather than on the one disposition that broke, so a
  // future preview-tier disposition resolving to `available_now` does not
  // reintroduce the same invisibility. The remaining availabilities
  // (`requires_server_setup`, `not_available_here`) still correctly withhold
  // the offer.
  return (
    entry.publicTier === "preview" && (availability === "experimental_opt_in" || availability === "available_now")
  );
}

/**
 * Classify whether adding a NEW account is self-service for this disposition.
 * This is the fact the Sources page must keep distinct from "this source has
 * existing working data": a source can collect data today yet not yet support
 * self-service add-another-account (the browser-bound dispositions).
 */
export function addAccountSupport(entry: ConnectorCatalogEntry): AddAccountSupport {
  if (isUnavailableSetupEntry(entry)) {
    return "not_self_service";
  }
  switch (entry.disposition) {
    case "local_collector_enroll":
    case "static_secret_connect":
    case "manual_upload_connect":
    case "browser_collector_manual":
    case "provider_auth_connect":
      return "self_service";
    case "browser_bound_runbook":
    case "manual_upload_pending":
      return "packaged_path_pending";
    case "provider_auth_deployment_blocked":
      return "deployment_prerequisite";
    case "static_secret_experimental":
      return "experimental_opt_in";
    default:
      return "not_self_service";
  }
}
