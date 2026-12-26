// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The consent screen's data contract — the client-side mirror of the
 * authorization server's `HostedMcpConsentChallengeModel`
 * (reference-implementation/server/routes/as-consent-ui-helpers.ts).
 *
 * Declared here rather than imported from the reference implementation
 * because this is a "use client" component tree: importing a server module
 * would drag its Node-only dependencies into the browser bundle. The AS is
 * the source of truth for the SHAPE; the console's own contract test
 * (consent-screen.test.ts) pins the two together so a field the server
 * renames cannot silently read as `undefined` here.
 *
 * Everything in this model is a FACT the server resolved. None of it is copy:
 * the sentences the owner reads are written in `consent-screen-client.tsx`,
 * except where the server owns the statement because only the server knows
 * whether it is true (`retention`, `purpose.description`).
 */

export type ConsentTrustTier = "unverified" | "domain" | "verified";

/** Manifest-declared brand glyph, shaped for `ConnectorIcon`'s `icon` prop. */
export interface ConsentSourceIcon {
  /** Declared brand background; without it a light glyph can sit on a light tile. */
  readonly backgroundColor?: string | null;
  readonly color?: string | null;
  readonly kind?: string | null;
  readonly svg?: string | null;
}

export interface ConsentStreamModel {
  /** Manifest-declared selectable fields; required fields remain selected. */
  readonly fields: ReadonlyArray<{
    readonly description?: string;
    readonly label?: string;
    readonly name: string;
    readonly required: boolean;
  }>;
  /** Total schema fields this stream would expose. `0` means the manifest declared none. */
  readonly fieldsTotal: number;
  /** `${sourceId}:${name}` — the id the accept request sends back. */
  readonly id: string;
  readonly label: string;
  readonly name: string;
  /** Console-only presentation hint; never changes the granted stream or its fields. */
  readonly inventoryOnly?: true;
  /** Set only when this type's copied-record count was read and is zero; an unread count leaves it unset. */
  readonly nothingCopied?: true;
  /** Opaque server encoding; the console echoes it, never parses it. */
  readonly selectionValue: string;
  readonly selected: boolean;
  readonly sentence: string;
  /**
   * Human phrasing of the stream's own time field, present only when the
   * manifest declares `consent_time_field`. Absent suppresses the data-range
   * control entirely — the stream has no date axis to narrow.
   */
  readonly timePhrase?: string;
  readonly timeMeaning?: string;
  /** What the source says about the dates of this type: a record can hold data from outside its date, or have no date. */
  readonly timeTerms?: { readonly contentMayExceed?: boolean; readonly undatedPossible?: boolean };
}

export interface ConsentSourceModel {
  readonly account: string;
  /** Records saved from a data source that was removed: its row shows the archive sentence even when alone. */
  readonly archived?: boolean;
  readonly archiveNote?: string;
  readonly accountLabel?: string;
  readonly connectionId?: string | null;
  /** Optional for compatibility with servers predating display identity. */
  readonly connectorId?: string;
  readonly icon?: ConsentSourceIcon | null;
  readonly id: string;
  readonly name: string;
  /** The name shown in Data sources when this account is reviewed. */
  readonly presentationName?: string;
  readonly selectionValue: string;
  readonly streams: readonly ConsentStreamModel[];
}

export function clientPublishedLinks(
  links: ReadonlyArray<{ readonly href: string; readonly label: string }>
): ReadonlyArray<{ readonly href: string; readonly label: string }> {
  return links.map((link) => ({ ...link, label: link.label === "Terms of service" ? "Terms" : link.label }));
}

export interface ConsentScreenModel {
  readonly accessMode: { readonly supported: readonly string[]; readonly value: string };
  /** Whose approval this is. Present only where several people share the install. */
  readonly approver?: { readonly name: string };
  readonly challenge: string;
  readonly client: {
    /** The origin the client PROVED it controls, or null when it proved none. */
    readonly domain: string | null;
    /**
     * The raw `client_id`, needed to compute `decision_digest` over the client
     * identity this screen displayed. A public authorize parameter, not a
     * secret. It is bound into the approval, and shown when the app gave no name.
     */
    readonly id: string;
    /** Same-origin URL for AS-cached approved logo bytes; null uses the monogram fallback. */
    readonly logo: string | null;
    readonly monogram: string;
    readonly nameNotice?: string | null;
    readonly name: string;
    readonly policyLinks: ReadonlyArray<{ readonly href: string; readonly label: string }>;
    /** The app has no way to renew its access, so it must ask again after a year at the latest. */
    readonly cannotRenew?: boolean;
    /** Host the owner will be sent back to. A different fact from `domain`. */
    readonly returnTo: string | null;
    readonly trust: ConsentTrustTier;
  };
  readonly grantExpiry: {
    readonly defaultId: string;
    readonly options: ReadonlyArray<{ readonly days: number | null; readonly id: string; readonly label: string }>;
  };
  readonly purpose: { readonly authorship?: "server"; readonly statement?: string; readonly declared?: boolean; readonly code: string; readonly description: string };
  readonly recordIdentifiers?: string;
  readonly retention: string;
  readonly afterGrant?: { readonly summary: readonly string[]; readonly details: readonly string[] };
  readonly reviewDigest: string;
  readonly sources: readonly ConsentSourceModel[];
}

/**
 * What a pending request's saved review adds to the model when the screen shows it as a review: the
 * choices are fixed, so the screen shows these facts and offers only Allow and Don't allow.
 * Built by `reviewedConsent` (grants/approvals/[approvalId]/review-consent-model.ts).
 */
export interface ConsentReviewFacts {
  readonly accessMode: string;
  readonly approvalId: string;
  /** What "everything" means for a request that asks for all kinds today; empty when it does not. */
  readonly breadth: string;
  /** False when who is asking could not be read: the page then claims no address and no name outside "Says it is". */
  readonly identityChecked: boolean;
  /** The name the request gave for the app, kept only for "Says it is <name>." when who is asking was not checked. */
  readonly claimedName: string | null;
  /** When the request ends, or null when its saved review states no end. */
  readonly expiresAt: string | null;
  /** The exact limits per kind (fields, specific records, dates), by `ConsentStreamModel.id`; empty when none. */
  readonly limits: Readonly<Record<string, string>>;
  /** The pending request the decision is bound to. */
  readonly requestUri: string;
}

export type ConsentActionResult =
  | { readonly ok: true; readonly redirectUrl: string }
  | { readonly ok: false; readonly message: string; readonly terminal?: true; readonly retryable?: never }
  | { readonly ok: false; readonly message: string; readonly retryable: true; readonly terminal?: never };

/** One source's decision: the source, and which of its streams the owner chose. */
export interface ConsentSelectedSource {
  readonly sourceId: string;
  readonly streamIds: readonly string[];
  readonly streamNames: readonly string[];
}

/**
 * What the owner decided, as the page submits it.
 *
 * `reviewDigest` is echoed from the model unchanged so the server can
 * re-resolve it and fail closed if the owner's eligible connections changed
 * while this page was open.
 */
export interface ConsentDecision {
  readonly accessMode: string;
  /** True only while the person's own tick on "This is what I want to share." is set. Nothing else makes it true. */
  readonly confirmed: boolean;
  /** A grant-expiry option id (`90d` / `1y` / `never`), or an ISO date the owner picked. */
  readonly grantExpiry: string;
  /** The person's named zone the picked day ends in; absent when no day was picked or the zone is not known (UTC). */
  readonly grantExpiryZone?: string;
  readonly reviewDigest: string;
  readonly sources: readonly ConsentSelectedSource[];
  /** Selected fields by `ConsentStreamModel.id`, validated against the manifest by the AS. */
  readonly streamFields: Readonly<Record<string, readonly string[]>>;
  /**
   * Per-stream DATA time range, keyed by `ConsentStreamModel.id`. Present only
   * for streams the owner actually bounded.
   *
   * Distinct from `grantExpiry` above: this narrows WHICH RECORDS the client
   * may read, while grant expiry bounds HOW LONG the authorization lives.
   * spec-core.md:889 lists them as concepts that MUST NOT be conflated, which
   * is why they are separate fields rather than one "date" notion.
   */
  readonly streamRanges: Readonly<Record<string, { since?: string; until?: string }>>;
}

export function plainCopy(value: string): string {
  return value
    .replace(/\bMCP client\b/giu, "app")
    .replace(/\bclients?\b/giu, "app")
    .replace(/\bscopes?\b/giu, "what it can read")
    .replace(/\bgrants?\b/giu, "access")
    .replace(/\bstreams?\b/giu, (word) => (word.toLowerCase() === "stream" ? "type of data" : "types of data"))
    .replace(/\btokens?\b/giu, "access details")
    .replace(/\bOAuth\b/giu, "sign-in")
    .replace(/\bPKCE\b/giu, "secure sign-in check")
    .replace(/\bchallenge\b/giu, "request")
    .replace(/\b([A-Za-z]+)_([A-Za-z]+)\b/gu, "$1 $2");
}

/**
 * `plainCopy` for a sentence that names the app. The app chose its own name, and
 * a name such as "Walk test client" must not be rewritten to "Walk test app".
 */
export function plainCopyKeepingName(value: string, name: string): string {
  return name ? value.split(name).map(plainCopy).join(name) : plainCopy(value);
}
