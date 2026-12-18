// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { execDynamicSqlAcknowledged } from "../lib/db.ts";
import { getDb } from "./db.ts";
import {
	completePairwiseIdentityLegacyBackfill,
	readPairwiseDeploymentIssuer,
	initializePairwiseIdentityRootKey,
	lookupPairwiseInstanceMapping,
	type PairwiseGrant,
	type PairwiseGrantIdentityContext,
	PairwiseIdentityContextError,
	type PairwiseInstanceHandleLookupResult,
	recordTrustedClientSectorMembership,
	type ValidatedPairwiseInstanceBindings,
	validatePairwiseInstanceBindings,
} from "./pairwise-identity.ts";
import { requireSystemScope, type SystemScope, systemScope } from "./person-scope.ts";
import { isPostgresStorageBackend, postgresQuery } from "./postgres-storage.ts";

export interface PairwiseAsResolvedInstance {
	source_id: string;
	stream: string;
	rs_instance: string;
}

export interface PairwiseAsSourceAuthority {
	canonicalSourceId: string;
	declarationVersion: string;
	acceptedLegacySourceAliases: readonly string[];
}

export interface PairwiseAsIdentityContext
	extends PairwiseGrantIdentityContext {
	/** Add a validated OAuth client to the immutable issuer-sector registry. */
	registerOAuthClient?(clientId: string): Promise<void>;
	/** Read-only lookup over retained instance and declaration facts. */
	resolveCanonicalSourceForInstance(
		internalInstanceId: string,
		internalSubjectId: string,
		declarationVersion?: string,
	):
		| PairwiseAsSourceAuthority
		| null
		| Promise<PairwiseAsSourceAuthority | null>;
}

/**
 * The issuer every per-app handle of this deployment is namespaced under. The issuer a deployment first recorded
 * wins over a configured one: the handles an app already holds are derived from it, so starting the same install
 * with a different configured issuer must not change them. Only an explicit issuer migration moves a recorded issuer.
 * Before anything is recorded, the configured issuer, then the configured public URL, then the listener this boot
 * bound (an ephemeral localhost port) name it.
 */
export async function resolvePairwiseDeploymentIssuer(sources: {
	configuredIssuer?: string | null;
	configuredPublicUrl?: string | null;
	ephemeralIssuer: string;
	/** Told when the configured issuer (or, with none, the configured public URL) differs from the recorded one, which then wins. */
	onIssuerMismatch?: (mismatch: { configured: string; recorded: string }) => void;
}): Promise<string> {
	const recorded = await readPairwiseDeploymentIssuer();
	// What a first boot would record, so drift is judged against the same candidate.
	const configured = sources.configuredIssuer || sources.configuredPublicUrl;
	if (recorded) {
		if (configured && configured !== recorded) {
			// Told as a diagnostic: a notifier that throws must not fail a start that can use the recorded issuer.
			try {
				sources.onIssuerMismatch?.({ configured, recorded });
			} catch {
				// the message is lost; the recorded issuer is still the one used
			}
		}
		return recorded;
	}
	return configured || sources.ephemeralIssuer;
}

/**
 * The start-up message for a configured issuer that differs from the recorded one. The only issuer migration in
 * the code is `migratePairwiseIdentityIssuer` (pairwise-identity.ts), a function exercised by tests and not wired to
 * any operator command, so the message says that rather than naming one.
 */
export function describePairwiseIssuerMismatch(mismatch: { configured: string; recorded: string }): string {
	return (
		`Pairwise identity: this install recorded the issuer ${mismatch.recorded}, but ${mismatch.configured} is configured. ` +
		"Keeping the recorded issuer, so the person ids apps already hold do not change. " +
		"Moving to the configured issuer needs an explicit issuer migration (migratePairwiseIdentityIssuer), which keeps every stored id; " +
		"there is no operator command for it yet, so until one exists the configured issuer has no effect on ids."
	);
}

/**
 * Everything the AS does after it binds and before startup completes: read the recorded issuer, initialise the
 * identity context, backfill the bindings. It is one block, so a failure in any step closes the listener when the
 * caller gave one (a half started AS must not stay bound while startup fails) and the error goes on. A caller that
 * wants the AS to keep serving through a failed step gives no listener and catches the error. Returns the issuer.
 */
export async function startPairwiseAfterListen(steps: {
	backfill: () => Promise<void>;
	closeListener?: () => Promise<void>;
	context: { initializeFromStorage(issuer: string): Promise<void> };
	resolveIssuer: () => Promise<string>;
}): Promise<string> {
	try {
		const issuer = await steps.resolveIssuer();
		await steps.context.initializeFromStorage(issuer);
		await steps.backfill();
		return issuer;
	} catch (error) {
		await steps.closeListener?.().catch(() => undefined);
		throw error;
	}
}

export class PairwiseAsIdentityContextSlot
	implements PairwiseAsIdentityContext
{
	private current: PairwiseAsIdentityContext | null = null;
	private readonly sectors = new Map<string, string>();

	get issuer(): string {
		return this.requireCurrent().issuer;
	}

	resolveClientSector(clientId: string): string {
		this.requireCurrent();
		const sector = this.sectors.get(clientId);
		if (!sector) {
			throw new PairwiseIdentityContextError(
				"Client has no immutable trusted identity-sector membership",
			);
		}
		return sector;
	}

	resolveCanonicalSourceForInstance(
		internalInstanceId: string,
		internalSubjectId: string,
		declarationVersion?: string,
	): ReturnType<
		PairwiseAsIdentityContext["resolveCanonicalSourceForInstance"]
	> {
		return this.requireCurrent().resolveCanonicalSourceForInstance(
			internalInstanceId,
			internalSubjectId,
			declarationVersion,
		);
	}

	async initializeFromStorage(issuer: string): Promise<void> {
		const clientIds = new Set<string>(["@owner"]);
		if (isPostgresStorageBackend()) {
			const clients = await postgresQuery<{ client_id: string }>(
				"SELECT client_id FROM oauth_clients UNION SELECT client_id FROM pairwise_identity_handles WHERE issuer=$1",
				[issuer],
			);
			for (const row of clients.rows) clientIds.add(row.client_id);
		} else {
			const clients = getDb()
				.prepare(
					"SELECT client_id FROM oauth_clients UNION SELECT client_id FROM pairwise_identity_handles WHERE issuer=?",
				)
				.all<{ client_id: string }>(issuer);
			for (const row of clients) clientIds.add(row.client_id);
		}
		const existing = new Map<string, string>();
		if (isPostgresStorageBackend()) {
			const memberships = await postgresQuery<{
				client_id: string;
				client_sector: string;
			}>(
				"SELECT client_id,client_sector FROM pairwise_trusted_client_sectors WHERE issuer=$1",
				[issuer],
			);
			for (const row of memberships.rows)
				existing.set(row.client_id, row.client_sector);
		} else {
			const memberships = getDb()
				.prepare(
					"SELECT client_id,client_sector FROM pairwise_trusted_client_sectors WHERE issuer=?",
				)
				.all<{ client_id: string; client_sector: string }>(issuer);
			for (const row of memberships)
				existing.set(row.client_id, row.client_sector);
		}
		const clients = [...clientIds].map((clientId) => {
			const trustedExistingSector = existing.get(clientId);
			return {
				clientId,
				...(trustedExistingSector
					? { trustedExistingSector }
					: clientId === "@owner"
						? { trustedExistingSector: "owner-account:v1" }
						: {}),
			};
		});
		this.current = await bootstrapPairwiseAsIdentityContext({
			issuer,
			clients,
		});
		this.sectors.clear();
		for (const client of clients) {
			this.sectors.set(
				client.clientId,
				client.trustedExistingSector ?? `oauth-client:${client.clientId}`,
			);
		}
	}

	async registerOAuthClient(clientId: string): Promise<void> {
		const current = this.requireCurrent();
		requireString(clientId, "client ID");
		const sector = `oauth-client:${clientId}`;
		await recordTrustedClientSectorMembership({
			clientId,
			clientSector: sector,
			issuer: current.issuer,
		});
		this.sectors.set(clientId, sector);
	}

	/** Register a client the first time one of its tokens is introspected; a no-op afterwards. */
	async ensureClientSector(clientId: string): Promise<void> {
		this.requireCurrent();
		if (!this.sectors.has(clientId)) await this.registerOAuthClient(clientId);
	}

	private requireCurrent(): PairwiseAsIdentityContext {
		if (!this.current) {
			throw new PairwiseIdentityContextError(
				"AS pairwise identity bootstrap is not complete",
			);
		}
		return this.current;
	}
}

export interface PairwiseAsClientSectorInput {
	clientId: string;
	/** Host of an OIDC sector_identifier_uri verified at registration. */
	verifiedOidcSectorHost?: string;
	/** Previously persisted immutable membership loaded during AS startup. */
	trustedExistingSector?: string;
}

/**
 * Verify an OIDC sector document at registration. The caller must pass this
 * result to bootstrap; the sector host alone is never treated as proof.
 */
export async function verifyOidcSectorIdentifier(input: {
	redirectUris: readonly string[];
	sectorIdentifierUri: string;
	fetchDocument: (uri: string) => Promise<unknown>;
}): Promise<string> {
	let sectorUrl: URL;
	try {
		sectorUrl = new URL(input.sectorIdentifierUri);
	} catch {
		throw new PairwiseIdentityContextError(
			"Invalid OIDC sector identifier URI",
		);
	}
	if (
		sectorUrl.protocol !== "https:" ||
		sectorUrl.username ||
		sectorUrl.password
	) {
		throw new PairwiseIdentityContextError(
			"OIDC sector identifier URI must use HTTPS",
		);
	}
	const document = await input.fetchDocument(sectorUrl.href);
	if (
		!Array.isArray(document) ||
		document.some((entry) => typeof entry !== "string") ||
		input.redirectUris.some((uri) => !document.includes(uri))
	) {
		throw new PairwiseIdentityContextError(
			"OIDC sector document must list every registered redirect URI",
		);
	}
	return sectorUrl.hostname.toLowerCase();
}

/** Initialize immutable identity membership and key state before AS issuance. */
export async function bootstrapPairwiseAsIdentityContext(input: {
	clients: readonly PairwiseAsClientSectorInput[];
	issuer: string;
}): Promise<PairwiseAsIdentityContext> {
	await initializePairwiseIdentityRootKey(input.issuer);
	const sectors = new Map<string, string>();
	for (const client of input.clients) {
		requireString(client.clientId, "client ID");
		const sector =
			client.trustedExistingSector ??
			(client.verifiedOidcSectorHost
				? `oidc-sector:${client.verifiedOidcSectorHost.toLowerCase()}`
				: `oauth-client:${client.clientId}`);
		await recordTrustedClientSectorMembership({
			clientId: client.clientId,
			clientSector: sector,
			issuer: input.issuer,
		});
		sectors.set(client.clientId, sector);
	}
	// Install-wide on purpose: marking the legacy-client backfill complete reads every person's handles.
	await completePairwiseIdentityLegacyBackfill(
		systemScope("pairwise identity setup across the install"),
		input.issuer,
	);
	return {
		issuer: input.issuer,
		resolveClientSector(clientId) {
			const sector = sectors.get(clientId);
			if (!sector) {
				throw new PairwiseIdentityContextError(
					"Client has no immutable trusted identity-sector membership",
				);
			}
			return sector;
		},
		resolveCanonicalSourceForInstance: (
			internalInstanceId,
			internalSubjectId,
			declarationVersion,
		) =>
			readPairwiseAsInstanceAuthority(
				internalInstanceId,
				internalSubjectId,
				declarationVersion,
			),
	};
}

/**
 * Parses the aliases a declaration version's own row accepts. The caller reads that row directly and never
 * takes the current row as a version's aliases verbatim: after a repair the current row unions every version's
 * ids, so comparing a version's aliases against it would reject re-recording that version with its own aliases,
 * and a legacy current row with no version row would block recording the version row that heals it. Where no
 * version row exists yet, the caller derives the version's aliases from the current row by subtracting the ids
 * other version rows account for.
 */
function parseVersionAuthorityAliases(stored: string[] | string): string[] {
	let aliases: unknown;
	try {
		aliases = typeof stored === "string" ? JSON.parse(stored) : stored;
	} catch {
		throw new PairwiseIdentityContextError(
			"Retained source alias authority is malformed",
		);
	}
	if (
		!Array.isArray(aliases) ||
		aliases.some((alias) => typeof alias !== "string" || !alias)
	) {
		throw new PairwiseIdentityContextError(
			"Retained source alias authority is malformed",
		);
	}
	return aliases;
}

export async function recordPairwiseAsInstanceAuthority(input: {
	acceptedLegacySourceAliases?: readonly string[];
	canonicalSourceId: string;
	declarationVersion: string;
	internalInstanceId: string;
	subjectId: string;
}): Promise<void> {
	requireString(input.canonicalSourceId, "canonical source ID");
	requireString(input.declarationVersion, "source declaration version");
	requireString(input.internalInstanceId, "internal instance ID");
	requireString(input.subjectId, "internal subject ID");
	const aliases = input.acceptedLegacySourceAliases ?? [];
	if (
		!Array.isArray(aliases) ||
		aliases.some((alias) => typeof alias !== "string" || !alias)
	) {
		throw new PairwiseIdentityContextError(
			"Invalid accepted source alias authority",
		);
	}
	const aliasesJson = JSON.stringify([...new Set(aliases)].sort());
	const retained = await readPairwiseAsInstanceAuthority(
		input.internalInstanceId,
		input.subjectId,
	);
	if (retained && retained.canonicalSourceId !== input.canonicalSourceId) {
		throw new PairwiseIdentityContextError(
			"Retained instance source authority conflicts with accepted declaration",
		);
	}
	if (isPostgresStorageBackend()) {
		await postgresQuery(
			`INSERT INTO pairwise_as_instance_authority(
			   subject_id, internal_instance_id, canonical_source_id, declaration_version,
			   accepted_legacy_source_aliases_json
			 ) VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT(subject_id,internal_instance_id) DO NOTHING`,
			[
				input.subjectId,
				input.internalInstanceId,
				input.canonicalSourceId,
				input.declarationVersion,
				aliasesJson,
			],
		);
	} else {
		execDynamicSqlAcknowledged(
			`INSERT INTO pairwise_as_instance_authority(
			   subject_id, internal_instance_id, canonical_source_id, declaration_version,
			   accepted_legacy_source_aliases_json
			 ) VALUES(?,?,?,?,?) ON CONFLICT(subject_id,internal_instance_id) DO NOTHING`,
			[
				input.subjectId,
				input.internalInstanceId,
				input.canonicalSourceId,
				input.declarationVersion,
				aliasesJson,
			],
		);
	}
	const retainedAfterInsert = await readPairwiseAsInstanceAuthority(
		input.internalInstanceId,
		input.subjectId,
	);
	if (
		!retainedAfterInsert ||
		retainedAfterInsert.canonicalSourceId !== input.canonicalSourceId
	) {
		throw new PairwiseIdentityContextError(
			"Retained instance source authority conflicts with accepted declaration",
		);
	}
	const declaredAliases = [...new Set(aliases)].sort();
	// The subtraction derivation: the current row's aliases minus the canonical id and every id another
	// version row accounts for (its canonical id and its aliases), normalized. The repair materializes a
	// legacy version row with exactly this set, so it is also the only stored set that could be that guess.
	const deriveVersionAliasesFromCurrent = async (
		currentAliases: readonly string[],
	): Promise<string[]> => {
		type OtherVersionRow = {
			accepted_legacy_source_aliases_json: string[] | string;
			canonical_source_id: string;
		};
		const otherRows = isPostgresStorageBackend()
			? (
					await postgresQuery<OtherVersionRow>(
						`SELECT canonical_source_id,
						        accepted_legacy_source_aliases_json::text AS accepted_legacy_source_aliases_json
						   FROM pairwise_as_instance_authority_versions
						  WHERE subject_id=$1 AND internal_instance_id=$2 AND declaration_version <> $3`,
						[input.subjectId, input.internalInstanceId, input.declarationVersion],
					)
				).rows
			: getDb()
					.prepare(
						`SELECT canonical_source_id, accepted_legacy_source_aliases_json
						   FROM pairwise_as_instance_authority_versions
						  WHERE subject_id=? AND internal_instance_id=? AND declaration_version <> ?`,
					)
					.all<OtherVersionRow>(
						input.subjectId,
						input.internalInstanceId,
						input.declarationVersion,
					);
		const otherVersionIds = new Set<string>();
		for (const other of otherRows) {
			otherVersionIds.add(other.canonical_source_id);
			// Skip malformed aliases in other version rows exactly as the repair's materialize inserts do
			// (only non-empty strings account for an id), so a malformed sibling row cannot block healing a
			// version the repair itself tolerated. A stored value that is not an array at all stays malformed.
			let otherAliases: unknown;
			try {
				otherAliases =
					typeof other.accepted_legacy_source_aliases_json === "string"
						? JSON.parse(other.accepted_legacy_source_aliases_json)
						: other.accepted_legacy_source_aliases_json;
			} catch {
				throw new PairwiseIdentityContextError(
					"Retained source alias authority is malformed",
				);
			}
			if (!Array.isArray(otherAliases)) {
				throw new PairwiseIdentityContextError(
					"Retained source alias authority is malformed",
				);
			}
			for (const alias of otherAliases) {
				if (typeof alias === "string" && alias) {
					otherVersionIds.add(alias);
				}
			}
		}
		return [...new Set(currentAliases)]
			.filter(
				(alias) =>
					alias !== input.canonicalSourceId && !otherVersionIds.has(alias),
			)
			.sort();
	};
	/**
	 * Bounded heal for a guessed version row. The subtraction derivation drops an alias this version and
	 * another version both legitimately accept (the shared renamed-source id), and the repair materializes
	 * that guess, so re-recording the version's true declaration must be able to restore the shared id.
	 * A declared set that differs from the stored (or fallback-derived) set is accepted only when the
	 * stored set is a subset of the declared set, every declared alias is already in the current row's
	 * aliases (a stale canonical form already present in the current row satisfies this), and the stored
	 * set still equals what the subtraction would derive from the current row right now, so only a row
	 * that could be the repair's guess is healable. A genuinely recorded version row that differs from
	 * the declaration still conflicts, unless it also matches the derivation; that is a bounded relaxation
	 * within ids the instance already accepts, because a post-union current row cannot distinguish a
	 * shared alias from one only another version accepted. The heal never widens a version beyond the
	 * current row's aliases, and once healed to a set the derivation no longer produces, a further
	 * differing declaration conflicts again.
	 */
	const canHealGuessedVersionAliases = async (
		storedAliases: readonly string[],
		currentAliases: readonly string[],
	): Promise<boolean> => {
		if (
			!storedAliases.every((alias) => declaredAliases.includes(alias)) ||
			!declaredAliases.every((alias) => currentAliases.includes(alias))
		) {
			return false;
		}
		const derived = await deriveVersionAliasesFromCurrent(currentAliases);
		return JSON.stringify([...storedAliases].sort()) === JSON.stringify(derived);
	};
	// Compare against the declaration version's own row only, never the current-row fallback (see parseVersionAuthorityAliases).
	type VersionRow = {
		accepted_legacy_source_aliases_json: string[] | string;
		canonical_source_id: string;
	};
	const readVersionRow = async (): Promise<VersionRow | undefined> =>
		isPostgresStorageBackend()
			? (
					await postgresQuery<VersionRow>(
						`SELECT canonical_source_id,
						        accepted_legacy_source_aliases_json::text AS accepted_legacy_source_aliases_json
						   FROM pairwise_as_instance_authority_versions
						  WHERE subject_id=$1 AND internal_instance_id=$2 AND declaration_version=$3`,
						[input.subjectId, input.internalInstanceId, input.declarationVersion],
					)
				).rows[0]
			: getDb()
					.prepare(
						`SELECT canonical_source_id, accepted_legacy_source_aliases_json
						   FROM pairwise_as_instance_authority_versions
						  WHERE subject_id=? AND internal_instance_id=? AND declaration_version=?`,
					)
					.get<VersionRow>(
						input.subjectId,
						input.internalInstanceId,
						input.declarationVersion,
					);
	const storedAliasesJson = (row: VersionRow): string =>
		typeof row.accepted_legacy_source_aliases_json === "string"
			? row.accepted_legacy_source_aliases_json
			: JSON.stringify(row.accepted_legacy_source_aliases_json);
	// Compare-and-swap heal rewrite: only the exact canonical id and alias JSON that passed the bounded-heal
	// check may be rewritten, so two concurrent writers healing the same guess with different declared sets
	// cannot both succeed (the loser updates 0 rows), and a row the repair's normalize just rewrote is not
	// clobbered. Returns whether the rewrite landed.
	const rewriteVersionRowWithDeclaredAliases = async (
		expected: VersionRow,
	): Promise<boolean> => {
		if (isPostgresStorageBackend()) {
			const result = await postgresQuery(
				`UPDATE pairwise_as_instance_authority_versions
				    SET canonical_source_id=$1, accepted_legacy_source_aliases_json=$2::jsonb
				  WHERE subject_id=$3 AND internal_instance_id=$4 AND declaration_version=$5
				    AND canonical_source_id=$6 AND accepted_legacy_source_aliases_json=$7::jsonb`,
				[
					input.canonicalSourceId,
					aliasesJson,
					input.subjectId,
					input.internalInstanceId,
					input.declarationVersion,
					expected.canonical_source_id,
					storedAliasesJson(expected),
				],
			);
			return (result.rowCount ?? 0) > 0;
		}
		const result = execDynamicSqlAcknowledged(
			`UPDATE pairwise_as_instance_authority_versions
			    SET canonical_source_id=?, accepted_legacy_source_aliases_json=?
			  WHERE subject_id=? AND internal_instance_id=? AND declaration_version=?
			    AND canonical_source_id=? AND accepted_legacy_source_aliases_json=?`,
			[
				input.canonicalSourceId,
				aliasesJson,
				input.subjectId,
				input.internalInstanceId,
				input.declarationVersion,
				expected.canonical_source_id,
				storedAliasesJson(expected),
			],
		);
		return result.changes > 0;
	};
	// Heal a guessed row the caller already validated. On a lost CAS race, re-read the row and re-run the
	// bounded-heal check once against the fresh row and current row; a concurrent writer that healed to the
	// same declared set is success, anything else is the existing conflict.
	const healVersionRow = async (expected: VersionRow): Promise<void> => {
		// A materialized guess always carries the current canonical id, so a differing canonical is
		// not a guess: conflict on the first attempt too, not only on the lost-race retry below.
		if (expected.canonical_source_id !== input.canonicalSourceId) {
			throw new PairwiseIdentityContextError(
				"Retained instance source authority conflicts with accepted declaration",
			);
		}
		if (await rewriteVersionRowWithDeclaredAliases(expected)) {
			return;
		}
		const fresh = await readVersionRow();
		if (fresh) {
			const freshAliases = parseVersionAuthorityAliases(
				fresh.accepted_legacy_source_aliases_json,
			);
			if (
				fresh.canonical_source_id === input.canonicalSourceId &&
				JSON.stringify([...freshAliases].sort()) === aliasesJson
			) {
				return;
			}
			const current = await readPairwiseAsInstanceAuthority(
				input.internalInstanceId,
				input.subjectId,
			);
			if (
				fresh.canonical_source_id === input.canonicalSourceId &&
				current &&
				current.canonicalSourceId === input.canonicalSourceId &&
				(await canHealGuessedVersionAliases(
					freshAliases,
					current.acceptedLegacySourceAliases,
				)) &&
				(await rewriteVersionRowWithDeclaredAliases(fresh))
			) {
				return;
			}
		}
		throw new PairwiseIdentityContextError(
			"Retained instance source authority conflicts with accepted declaration",
		);
	};
	const row = await readVersionRow();
	// No version row yet: a concurrent writer may not have written it, or this version predates version rows.
	// A current row for this same version may already carry the instance-wide union an earlier repair merged
	// into it, so it is never taken as this version's own aliases verbatim. Derive them instead by removing
	// every id another version row accounts for (its canonical id and its aliases), normalized. An id another
	// version also accounts for is dropped rather than kept: the union cannot tell whose it was, and dropping
	// fails closed where keeping it would widen this version to ids only another version accepted. The same
	// derivation materializes the legacy version row in the repair below; the bounded heal below restores a shared
	// alias that derivation had to drop.
	let retainedVersionAliases: string[] | null = null;
	if (row) {
		retainedVersionAliases = parseVersionAuthorityAliases(
			row.accepted_legacy_source_aliases_json,
		);
	} else if (
		retainedAfterInsert.declarationVersion === input.declarationVersion
	) {
		retainedVersionAliases = await deriveVersionAliasesFromCurrent(
			retainedAfterInsert.acceptedLegacySourceAliases,
		);
	}
	if (
		retainedVersionAliases &&
		JSON.stringify([...retainedVersionAliases].sort()) !== aliasesJson
	) {
		if (
			!(await canHealGuessedVersionAliases(
				retainedVersionAliases,
				retainedAfterInsert.acceptedLegacySourceAliases,
			))
		) {
			throw new PairwiseIdentityContextError(
				"Retained instance source authority conflicts with accepted declaration",
			);
		}
		// Heal a materialized guess in place; with no version row yet, the insert below records the
		// declared set the fallback derivation would otherwise have rejected.
		if (row) {
			await healVersionRow(row);
		}
	}
	if (isPostgresStorageBackend()) {
		await postgresQuery(
			`INSERT INTO pairwise_as_instance_authority_versions(
			   subject_id, internal_instance_id, canonical_source_id, declaration_version,
			   accepted_legacy_source_aliases_json
			 ) VALUES($1,$2,$3,$4,$5::jsonb)
			 ON CONFLICT(subject_id,internal_instance_id,declaration_version) DO NOTHING`,
			[
				input.subjectId,
				input.internalInstanceId,
				input.canonicalSourceId,
				input.declarationVersion,
				aliasesJson,
			],
		);
	} else {
		execDynamicSqlAcknowledged(
			`INSERT INTO pairwise_as_instance_authority_versions(
			   subject_id, internal_instance_id, canonical_source_id, declaration_version,
			   accepted_legacy_source_aliases_json
			 ) VALUES(?,?,?,?,?)
			 ON CONFLICT(subject_id,internal_instance_id,declaration_version) DO NOTHING`,
			[
				input.subjectId,
				input.internalInstanceId,
				input.canonicalSourceId,
				input.declarationVersion,
				aliasesJson,
			],
		);
	}
	let authority = await readPairwiseAsInstanceAuthority(
		input.internalInstanceId,
		input.subjectId,
		input.declarationVersion,
	);
	if (
		!authority ||
		authority.canonicalSourceId !== input.canonicalSourceId ||
		JSON.stringify([...authority.acceptedLegacySourceAliases].sort()) !==
			aliasesJson
	) {
		// The repair may have materialized its guessed row after the check above and won the insert race;
		// apply the same bounded heal against the current row as it stands now instead of throwing.
		const current = authority
			? await readPairwiseAsInstanceAuthority(
					input.internalInstanceId,
					input.subjectId,
				)
			: null;
		if (
			!authority ||
			!current ||
			current.canonicalSourceId !== input.canonicalSourceId ||
			!(await canHealGuessedVersionAliases(
				authority.acceptedLegacySourceAliases,
				current.acceptedLegacySourceAliases,
			))
		) {
			throw new PairwiseIdentityContextError(
				"Retained instance source authority conflicts with accepted declaration",
			);
		}
		const guessedRow = await readVersionRow();
		if (
			!guessedRow ||
			JSON.stringify(
				[...parseVersionAuthorityAliases(guessedRow.accepted_legacy_source_aliases_json)].sort(),
			) !== JSON.stringify([...authority.acceptedLegacySourceAliases].sort()) ||
			guessedRow.canonical_source_id !== authority.canonicalSourceId
		) {
			throw new PairwiseIdentityContextError(
				"Retained instance source authority conflicts with accepted declaration",
			);
		}
		await healVersionRow(guessedRow);
		authority = await readPairwiseAsInstanceAuthority(
			input.internalInstanceId,
			input.subjectId,
			input.declarationVersion,
		);
		if (
			!authority ||
			authority.canonicalSourceId !== input.canonicalSourceId ||
			JSON.stringify([...authority.acceptedLegacySourceAliases].sort()) !==
				aliasesJson
		) {
			throw new PairwiseIdentityContextError(
				"Retained instance source authority conflicts with accepted declaration",
			);
		}
	}
}

/**
 * Point every retained declaration version of an instance at the source its current authority names, keeping the id
 * the version was accepted under as a legacy alias.
 *
 * Moving a connector's source id moves its grants, its handles and the current authority row together, and a
 * version row is only ever recorded under the current source, so a version row that names another source can only
 * be one a move left behind before moves covered version rows. Such a row fails every grant for that instance on its
 * source check, so the app reading through the grant gets no instance bindings. A version row never gains an alias
 * only another version accepted: each version row is normalized from its own aliases plus its own stale canonical
 * id when that differs from the current canonical, distinct, sorted and never naming the current id. A current row
 * whose declaration version has no version row (recorded before version rows existed) first gets one materialized
 * from the current row's aliases minus every id another version row accounts for (its canonical id and its
 * aliases), normalized in the insert itself. An earlier repair may already have unioned the current row, and
 * copying it verbatim would cement that widening into the version row and then block re-recording the version
 * with its true aliases; subtracting the other versions' ids yields the same set from a pre- or post-union
 * current row, and normalizing in the insert keeps the returned count exact (the version normalize below does
 * not rewrite a just-materialized row). Both materialize inserts keep only non-empty string aliases, matching
 * parseVersionAuthorityAliases, so malformed stored aliases (a number, an empty string) are never cemented
 * into the guessed row. That guess fails closed when another version shares an alias this version also
 * accepts; recording this version's declaration again heals it under the bounded rule in
 * recordPairwiseAsInstanceAuthority. The current row is the instance-wide repair target and may gain every version row's canonical ids and aliases, normalized
 * even where the canonical ids already agree. Install-wide and idempotent; returns how many distinct rows it materialized or changed
 * (a current row changed by both PostgreSQL unions counts once), so 0 means no write.
 */
export async function alignPairwiseAuthorityVersionsWithCurrent(
	scope: SystemScope,
): Promise<number> {
	requireSystemScope(scope);
	if (isPostgresStorageBackend()) {
		const materializedResult = await postgresQuery(
			`INSERT INTO pairwise_as_instance_authority_versions(
			   subject_id, internal_instance_id, canonical_source_id, declaration_version,
			   accepted_legacy_source_aliases_json
			 ) SELECT a.subject_id, a.internal_instance_id, a.canonical_source_id, a.declaration_version,
			          COALESCE((SELECT jsonb_agg(DISTINCT alias ORDER BY alias)
			                      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.accepted_legacy_source_aliases_json) = 'array' THEN a.accepted_legacy_source_aliases_json ELSE '[]'::jsonb END) AS elem,
			                           LATERAL (SELECT elem #>> '{}' AS alias) own
			                     WHERE jsonb_typeof(elem) = 'string' AND own.alias <> ''
			                       AND own.alias <> a.canonical_source_id
			                       AND NOT EXISTS (SELECT 1 FROM pairwise_as_instance_authority_versions v
			                                        WHERE v.subject_id = a.subject_id
			                                          AND v.internal_instance_id = a.internal_instance_id
			                                          AND v.declaration_version <> a.declaration_version
			                                          AND (v.canonical_source_id = own.alias
			                                               OR EXISTS (SELECT 1
			                                                            FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.accepted_legacy_source_aliases_json) = 'array' THEN v.accepted_legacy_source_aliases_json ELSE '[]'::jsonb END) AS other_elem
			                                                           WHERE jsonb_typeof(other_elem) = 'string'
			                                                             AND other_elem #>> '{}' <> ''
			                                                             AND other_elem #>> '{}' = own.alias)))), '[]'::jsonb)
			     FROM pairwise_as_instance_authority a
			    WHERE true
			   ON CONFLICT(subject_id,internal_instance_id,declaration_version) DO NOTHING`,
		);
		// Filter malformed stored aliases (non-string, empty) out of the union and normalize inputs exactly as
		// the materialize inserts do, so a numeric alias is never coerced to its string form and cemented as
		// an accepted source id.
		// Same pre-image discipline as the version normalize below: carry the current row's canonical
		// id and alias JSON the merged set was computed from and predicate the UPDATE on both still
		// matching, so a source move committing while the UPDATE waits on the row lock is not
		// overwritten by the stale snapshot set. Rows skipped for a concurrent change are reported
		// (updated = false) so the caller retries the union against the fresh row instead of leaving
		// current-row readers rejecting a retained legacy id until the next align. A non-array stored
		// alias value expands to no aliases (jsonb_typeof guard) rather than aborting the align.
		const currentUnionQuery = `WITH merged AS (
			   SELECT a.subject_id, a.internal_instance_id,
					  a.canonical_source_id AS pre_canonical,
					  a.accepted_legacy_source_aliases_json AS pre_aliases,
					  (SELECT COALESCE(jsonb_agg(DISTINCT alias ORDER BY alias), '[]'::jsonb)
						 FROM (SELECT elem #>> '{}' AS alias
								 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(a.accepted_legacy_source_aliases_json) = 'array' THEN a.accepted_legacy_source_aliases_json ELSE '[]'::jsonb END) AS elem
								WHERE jsonb_typeof(elem) = 'string' AND elem #>> '{}' <> ''
								UNION ALL
								SELECT elem #>> '{}' AS alias
								  FROM pairwise_as_instance_authority_versions v,
									   jsonb_array_elements(CASE WHEN jsonb_typeof(v.accepted_legacy_source_aliases_json) = 'array' THEN v.accepted_legacy_source_aliases_json ELSE '[]'::jsonb END) AS elem
								 WHERE v.subject_id = a.subject_id
								   AND v.internal_instance_id = a.internal_instance_id
								   AND jsonb_typeof(elem) = 'string' AND elem #>> '{}' <> ''
								UNION ALL
								SELECT v.canonical_source_id AS alias
								  FROM pairwise_as_instance_authority_versions v
								 WHERE v.subject_id = a.subject_id
								   AND v.internal_instance_id = a.internal_instance_id) s
						WHERE alias <> a.canonical_source_id) AS aliases
				 FROM pairwise_as_instance_authority a
				WHERE $1::text IS NULL
				   OR (a.subject_id = $1 AND a.internal_instance_id = $2)),
			 updated AS (
			 UPDATE pairwise_as_instance_authority a
				SET accepted_legacy_source_aliases_json = m.aliases
			   FROM merged m
			  WHERE m.subject_id = a.subject_id
				AND m.internal_instance_id = a.internal_instance_id
				AND a.canonical_source_id = m.pre_canonical
				AND a.accepted_legacy_source_aliases_json IS NOT DISTINCT FROM m.pre_aliases
				AND a.accepted_legacy_source_aliases_json IS DISTINCT FROM m.aliases
			 RETURNING a.subject_id, a.internal_instance_id)
			 SELECT subject_id, internal_instance_id, true AS updated FROM updated
			 UNION ALL
			 SELECT m.subject_id, m.internal_instance_id, false AS updated FROM merged m
			  WHERE m.pre_aliases IS DISTINCT FROM m.aliases
				AND NOT EXISTS (SELECT 1 FROM updated u
								 WHERE u.subject_id = m.subject_id
								   AND u.internal_instance_id = m.internal_instance_id)`;
		// One install-wide pass, then retry only the rows a concurrent move skipped, each
		// with its own bound: contention on unrelated rows must not consume another row's
		// attempts, and a row that still cannot be unioned after its bound is reported as
		// incomplete (the caller logs it and the next align retries) instead of the align
		// returning success while that connection still rejects a retained source id.
		type UnionOutcome = { changed: Set<string>; incomplete: { internal_instance_id: string; subject_id: string }[] };
		const runCurrentUnion = async (): Promise<UnionOutcome> => {
			const changed = new Set<string>();
			type UnionRow = { internal_instance_id: string; subject_id: string; updated: boolean };
			const collect = (rows: UnionRow[]): UnionRow[] => {
				const skipped: UnionRow[] = [];
				for (const row of rows) {
					if (row.updated) {
						changed.add(`${row.subject_id}\0${row.internal_instance_id}`);
					} else {
						skipped.push(row);
					}
				}
				return skipped;
			};
			const pending = collect(
				(await postgresQuery<UnionRow>(currentUnionQuery, [null, null])).rows,
			);
			const incomplete: UnionRow[] = [];
			for (const row of pending) {
				let skipped = [row];
				for (let attempt = 0; attempt < 10 && skipped.length > 0; attempt += 1) {
					skipped = collect(
						(
							await postgresQuery<UnionRow>(currentUnionQuery, [
								row.subject_id,
								row.internal_instance_id,
							])
						).rows,
					);
				}
				incomplete.push(...skipped);
			}
			return { changed, incomplete };
		};
		// A row still incomplete after the first union does not stop the version normalize or the
		// second union for every other row; only what the second union also cannot finish is reported.
		const { changed: currentChanged } = await runCurrentUnion();
		// Normalize only a row still matching the pre-image the merged set was computed from: if a
		// concurrent heal committed while this update waited on the row lock, READ COMMITTED
		// re-evaluates the WHERE against the healed row, the pre-image check fails, and the stale
		// merged set is skipped instead of clobbering the heal. A later align normalizes if needed.
		const result = await postgresQuery(
			`WITH merged AS (
			   SELECT v.subject_id, v.internal_instance_id, v.declaration_version,
					  v.canonical_source_id AS pre_canonical,
					  v.accepted_legacy_source_aliases_json AS pre_aliases,
					  a.canonical_source_id AS canonical,
					  (SELECT COALESCE(jsonb_agg(DISTINCT alias ORDER BY alias), '[]'::jsonb)
						 FROM (SELECT elem #>> '{}' AS alias
								 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(v.accepted_legacy_source_aliases_json) = 'array' THEN v.accepted_legacy_source_aliases_json ELSE '[]'::jsonb END) AS elem
								WHERE jsonb_typeof(elem) = 'string' AND elem #>> '{}' <> ''
								UNION ALL
								SELECT v.canonical_source_id AS alias) s
						WHERE alias <> a.canonical_source_id) AS aliases
				 FROM pairwise_as_instance_authority_versions v
				 JOIN pairwise_as_instance_authority a
				   ON a.subject_id = v.subject_id AND a.internal_instance_id = v.internal_instance_id)
			 UPDATE pairwise_as_instance_authority_versions v
				SET canonical_source_id = m.canonical,
					accepted_legacy_source_aliases_json = m.aliases
			   FROM merged m
			  WHERE m.subject_id = v.subject_id
				AND m.internal_instance_id = v.internal_instance_id
				AND m.declaration_version = v.declaration_version
				AND v.canonical_source_id = m.pre_canonical
				AND v.accepted_legacy_source_aliases_json IS NOT DISTINCT FROM m.pre_aliases
				AND (v.canonical_source_id <> m.canonical
					 OR v.accepted_legacy_source_aliases_json IS DISTINCT FROM m.aliases)`,
		);
		// Re-run the current-row union after the version normalize: a version row recorded concurrently
		// after the first union would otherwise leave its alias absent from the current row until the next
		// align, even though this align already saw that row. Repeating the union is the smaller change
		// than wrapping the repair in a transaction, because the record path takes no lock a transaction
		// here could share, so a transaction alone would not exclude that concurrent record.
		const { changed: reunitedChanged, incomplete } = await runCurrentUnion();
		if (incomplete.length > 0) {
			const named = incomplete.slice(0, 5).map((row) => `${row.subject_id}/${row.internal_instance_id}`);
			const more = incomplete.length > named.length ? ` and ${incomplete.length - named.length} more` : "";
			throw new Error(
				`Pairwise authority align incomplete: current-row union could not finish for ${named.join(", ")}${more} after per-row retries; a later align must retry`,
			);
		}
		const changedCurrentRows = new Set([...currentChanged, ...reunitedChanged]);
		return (
			(materializedResult.rowCount ?? 0) +
			changedCurrentRows.size +
			(result.rowCount ?? 0)
		);
	}
	const current = `SELECT a.canonical_source_id FROM pairwise_as_instance_authority a
	  WHERE a.subject_id = v.subject_id AND a.internal_instance_id = v.internal_instance_id`;
	const mergedCurrentAliases = `(
		  SELECT json_group_array(value) FROM (
			SELECT DISTINCT value FROM (
			  SELECT je.value FROM json_each(CASE WHEN json_valid(a.accepted_legacy_source_aliases_json) AND json_type(a.accepted_legacy_source_aliases_json) = 'array' THEN a.accepted_legacy_source_aliases_json ELSE '[]' END) je
			   WHERE json_valid(a.accepted_legacy_source_aliases_json) AND json_type(a.accepted_legacy_source_aliases_json) = 'array'
			     AND je.type = 'text' AND je.value <> ''
			  UNION ALL
			  SELECT je.value FROM pairwise_as_instance_authority_versions v, json_each(CASE WHEN json_valid(v.accepted_legacy_source_aliases_json) AND json_type(v.accepted_legacy_source_aliases_json) = 'array' THEN v.accepted_legacy_source_aliases_json ELSE '[]' END) je
			   WHERE v.subject_id = a.subject_id AND v.internal_instance_id = a.internal_instance_id
			     AND json_valid(v.accepted_legacy_source_aliases_json) AND json_type(v.accepted_legacy_source_aliases_json) = 'array'
			     AND je.type = 'text' AND je.value <> ''
			  UNION ALL
			  SELECT v.canonical_source_id AS value FROM pairwise_as_instance_authority_versions v
			   WHERE v.subject_id = a.subject_id AND v.internal_instance_id = a.internal_instance_id)
			 WHERE value <> a.canonical_source_id
			 ORDER BY value))`;
	const materializedResult = execDynamicSqlAcknowledged(
		`INSERT INTO pairwise_as_instance_authority_versions(
			   subject_id, internal_instance_id, canonical_source_id, declaration_version,
			   accepted_legacy_source_aliases_json
			 ) SELECT a.subject_id, a.internal_instance_id, a.canonical_source_id, a.declaration_version,
			          COALESCE((SELECT json_group_array(alias) FROM (
			                      SELECT DISTINCT own.value AS alias
			                        FROM json_each(CASE WHEN json_valid(a.accepted_legacy_source_aliases_json) AND json_type(a.accepted_legacy_source_aliases_json) = 'array' THEN a.accepted_legacy_source_aliases_json ELSE '[]' END) own
			                       WHERE json_valid(a.accepted_legacy_source_aliases_json) AND json_type(a.accepted_legacy_source_aliases_json) = 'array'
			                         AND own.type = 'text' AND own.value <> ''
			                         AND own.value <> a.canonical_source_id
			                         AND NOT EXISTS (SELECT 1 FROM pairwise_as_instance_authority_versions v
			                                          WHERE v.subject_id = a.subject_id
			                                            AND v.internal_instance_id = a.internal_instance_id
			                                            AND v.declaration_version <> a.declaration_version
			                                            AND (v.canonical_source_id = own.value
			                                                 OR EXISTS (SELECT 1
			                                                              FROM json_each(CASE WHEN json_valid(v.accepted_legacy_source_aliases_json) AND json_type(v.accepted_legacy_source_aliases_json) = 'array' THEN v.accepted_legacy_source_aliases_json ELSE '[]' END) je
			                                                             WHERE json_valid(v.accepted_legacy_source_aliases_json) AND json_type(v.accepted_legacy_source_aliases_json) = 'array'
			                                                               AND je.type = 'text' AND je.value <> ''
			                                                             AND je.value = own.value)))
			                       ORDER BY alias)), '[]')
			     FROM pairwise_as_instance_authority a
			    WHERE true
			   ON CONFLICT(subject_id,internal_instance_id,declaration_version) DO NOTHING`,
		[],
	);
	const currentResult = execDynamicSqlAcknowledged(
		`UPDATE pairwise_as_instance_authority AS a
			SET accepted_legacy_source_aliases_json = ${mergedCurrentAliases}
		  WHERE a.accepted_legacy_source_aliases_json <> ${mergedCurrentAliases}`,
		[],
	);
	const mergedVersionAliases = `(
		  SELECT json_group_array(value) FROM (
			SELECT DISTINCT value FROM (
			  SELECT je.value FROM json_each(CASE WHEN json_valid(v.accepted_legacy_source_aliases_json) AND json_type(v.accepted_legacy_source_aliases_json) = 'array' THEN v.accepted_legacy_source_aliases_json ELSE '[]' END) je
			   WHERE json_valid(v.accepted_legacy_source_aliases_json) AND json_type(v.accepted_legacy_source_aliases_json) = 'array'
			     AND je.type = 'text' AND je.value <> ''
			  UNION ALL
			  SELECT v.canonical_source_id AS value)
			 WHERE value <> (${current})
			 ORDER BY value))`;
	const result = execDynamicSqlAcknowledged(
		`UPDATE pairwise_as_instance_authority_versions AS v
			SET accepted_legacy_source_aliases_json = ${mergedVersionAliases},
				canonical_source_id = (${current})
		  WHERE EXISTS (SELECT 1 FROM pairwise_as_instance_authority a
						 WHERE a.subject_id = v.subject_id AND a.internal_instance_id = v.internal_instance_id)
			AND ((${current}) <> v.canonical_source_id
				 OR v.accepted_legacy_source_aliases_json <> ${mergedVersionAliases})`,
		[],
	);
	return materializedResult.changes + currentResult.changes + result.changes;
}

export async function readPairwiseAsInstanceAuthority(
	internalInstanceId: string,
	subjectId: string,
	declarationVersion?: string,
): Promise<PairwiseAsSourceAuthority | null> {
	type AuthorityRow = {
		accepted_legacy_source_aliases_json: string[] | string;
		canonical_source_id: string;
		declaration_version: string;
	};
	const readRow = async (
		table:
			| "pairwise_as_instance_authority"
			| "pairwise_as_instance_authority_versions",
	) => {
		if (isPostgresStorageBackend()) {
			const versionClause = table.endsWith("_versions")
				? " AND declaration_version=$3"
				: "";
			const params = table.endsWith("_versions")
				? [subjectId, internalInstanceId, declarationVersion]
				: [subjectId, internalInstanceId];
			return (
				await postgresQuery<AuthorityRow>(
					`SELECT canonical_source_id, declaration_version,
				        accepted_legacy_source_aliases_json::text AS accepted_legacy_source_aliases_json
				   FROM ${table}
				  WHERE subject_id=$1 AND internal_instance_id=$2${versionClause}`,
					params,
				)
			).rows[0];
		}
		const versionClause = table.endsWith("_versions")
			? " AND declaration_version=?"
			: "";
		const params = table.endsWith("_versions")
			? [subjectId, internalInstanceId, declarationVersion]
			: [subjectId, internalInstanceId];
		return getDb()
			.prepare(
				`SELECT canonical_source_id, declaration_version, accepted_legacy_source_aliases_json
				   FROM ${table}
				  WHERE subject_id=? AND internal_instance_id=?${versionClause}`,
			)
			.get<AuthorityRow>(...params);
	};
	let row = declarationVersion
		? await readRow("pairwise_as_instance_authority_versions")
		: undefined;
	if (!row) {
		row = await readRow("pairwise_as_instance_authority");
		if (declarationVersion && row?.declaration_version !== declarationVersion)
			return null;
	}
	if (!row) return null;
	let aliases: unknown;
	try {
		aliases =
			typeof row.accepted_legacy_source_aliases_json === "string"
				? JSON.parse(row.accepted_legacy_source_aliases_json)
				: row.accepted_legacy_source_aliases_json;
	} catch {
		throw new PairwiseIdentityContextError(
			"Retained source alias authority is malformed",
		);
	}
	if (
		!Array.isArray(aliases) ||
		aliases.some((alias) => typeof alias !== "string" || !alias)
	) {
		throw new PairwiseIdentityContextError(
			"Retained source alias authority is malformed",
		);
	}
	return {
		acceptedLegacySourceAliases: aliases,
		canonicalSourceId: row.canonical_source_id,
		declarationVersion: row.declaration_version,
	};
}

export interface PairwiseAsGrantProjection {
	grant: PairwiseGrant & { grant_id: string };
	resolvedInstances: readonly PairwiseAsResolvedInstance[];
}

export type PairwiseInstanceBindingTarget =
	| {
			kind: "core";
			grant: PairwiseGrant & { grant_id: string };
			resolvedInstances: readonly PairwiseAsResolvedInstance[];
	  }
	| {
			kind: "package";
			children: readonly PairwiseAsGrantProjection[];
	  };

export interface BuildPairwiseInstanceBindingsInput {
	context: PairwiseAsIdentityContext;
	internalSubjectId: string;
	clientId: string;
	target: PairwiseInstanceBindingTarget;
}

/**
 * Produces RS-only bindings for the exact stream/handle pairs already approved
 * in the target grants. Callers supply verified historical mappings, including
 * retired instances. A lost persisted mapping is omitted so the RS fails closed;
 * this function does not discover, filter, or reconstruct mappings.
 */
export async function buildPairwiseInstanceBindings(
	input: BuildPairwiseInstanceBindingsInput,
): Promise<ValidatedPairwiseInstanceBindings> {
	if (!input || typeof input !== "object") {
		throw new PairwiseIdentityContextError("Invalid binding producer input");
	}
	requireString(input.internalSubjectId, "internal subject ID");
	requireString(input.clientId, "client ID");
	if (
		!input.context ||
		typeof input.context.resolveClientSector !== "function" ||
		typeof input.context.resolveCanonicalSourceForInstance !== "function"
	) {
		throw new PairwiseIdentityContextError("Invalid trusted identity context");
	}
	const clientSector = input.context.resolveClientSector(input.clientId);
	requireString(clientSector, "trusted client sector");
	const grants = projectedGrants(input.target);

	const bindings = [];
	const mappingByHandle = new Map<
		string,
		PairwiseInstanceHandleLookupResult | null
	>();
	const lookupHandle = async (
		instanceHandle: string,
	): Promise<PairwiseInstanceHandleLookupResult | null> => {
		if (mappingByHandle.has(instanceHandle)) {
			return mappingByHandle.get(instanceHandle) ?? null;
		}
		const mapping = await lookupPairwiseInstanceMapping({
			clientId: input.clientId,
			clientSector,
			instanceHandle,
			issuer: input.context.issuer,
			subjectId: input.internalSubjectId,
		});
		mappingByHandle.set(instanceHandle, mapping);
		return mapping;
	};

	for (const projection of grants) {
		const grant = projection.grant;
		if (grant.client?.client_id !== input.clientId) {
			throw new PairwiseIdentityContextError("Projected grant client mismatch");
		}
		requireString(grant.source?.id, "canonical source ID");
		const declarationVersion = (
			grant as typeof grant & {
				source_declaration?: { version?: unknown };
			}
		).source_declaration?.version;
		requireString(declarationVersion, "source declaration version");
		if (!Array.isArray(grant.streams) || grant.streams.length === 0) {
			throw new PairwiseIdentityContextError("Projected grant has no streams");
		}
		const grantId = grant.grant_id;
		requireString(grantId, "grant ID");
		const tuples = projection.resolvedInstances;
		if (!Array.isArray(tuples) || tuples.length === 0) {
			throw new PairwiseIdentityContextError(
				"Missing resolved instance tuples",
			);
		}

		const expected = new Map<string, string[]>();
		const seenStreams = new Set<string>();
		for (const stream of grant.streams) {
			requireString(stream?.name, "stream");
			if (seenStreams.has(stream.name)) {
				throw new PairwiseIdentityContextError(
					"Duplicate projected grant stream",
				);
			}
			seenStreams.add(stream.name);
			if (
				!Array.isArray(stream.instance_ids) ||
				stream.instance_ids.length === 0
			) {
				throw new PairwiseIdentityContextError(
					"Projected grant stream has no resolved instance handles",
				);
			}
			const streamHandles: string[] = [];
			for (const instanceId of stream.instance_ids) {
				requireString(instanceId, "instance handle");
				if (streamHandles.includes(instanceId)) {
					throw new PairwiseIdentityContextError(
						"Duplicate projected grant instance",
					);
				}
				streamHandles.push(instanceId);
			}
			expected.set(stream.name, streamHandles);
		}

		const resolvedPairs = new Set<string>();
		for (const tuple of tuples) {
			if (!tuple || tuple.source_id !== grant.source.id) {
				throw new PairwiseIdentityContextError(
					"Resolved source must match the canonical projected grant source",
				);
			}
			requireString(tuple.stream, "stream");
			requireString(tuple.rs_instance, "resolved RS instance");
			const streamHandles = expected.get(tuple.stream);
			if (!streamHandles) {
				throw new PairwiseIdentityContextError(
					"Resolved tuple stream is not authorized by the projected grant",
				);
			}
			const mappedHandles: string[] = [];
			let hasPersistedMapping = false;
			let hasMissingMapping = false;
			for (const instanceId of streamHandles) {
				const mapping = await lookupHandle(instanceId);
				if (mapping !== null) hasPersistedMapping = true;
				else hasMissingMapping = true;
				if (mapping?.internalId === tuple.rs_instance) {
					mappedHandles.push(instanceId);
				}
			}
			if (mappedHandles.length > 1) {
				throw new PairwiseIdentityContextError(
					"Resolved tuple matches multiple projected grant handles",
				);
			}
			if (mappedHandles.length === 0) {
				if (hasPersistedMapping && !hasMissingMapping) {
					throw new PairwiseIdentityContextError(
						"Resolved tuple conflicts with a persisted grant mapping",
					);
				}
				continue;
			}
			const instanceId = mappedHandles[0] as string;
			const mapping = mappingByHandle.get(instanceId);
			if (!mapping) {
				throw new PairwiseIdentityContextError(
					"Resolved tuple has no persisted instance mapping",
				);
			}
			await assertTrustedSourceAuthority(
				input.context,
				mapping,
				input.internalSubjectId,
				grant.source.id,
				declarationVersion,
			);
			const key = pairKey(tuple.stream, tuple.rs_instance);
			if (resolvedPairs.has(key)) {
				throw new PairwiseIdentityContextError(
					"Duplicate resolved instance tuple",
				);
			}
			resolvedPairs.add(key);
			bindings.push({
				...(input.target.kind === "package" ? { grant_id: grantId } : {}),
				instance_id: instanceId,
				rs_instance: tuple.rs_instance,
				source_id: tuple.source_id,
				stream: tuple.stream,
			});
		}
		for (const [stream, streamHandles] of expected) {
			for (const instanceId of streamHandles) {
				const mapping = await lookupHandle(instanceId);
				if (
					mapping !== null &&
					!resolvedPairs.has(pairKey(stream, mapping.internalId))
				) {
					throw new PairwiseIdentityContextError(
						"Projected grant instance has no resolved RS mapping",
					);
				}
			}
		}
	}
	return validatePairwiseInstanceBindings(bindings);
}

async function assertTrustedSourceAuthority(
	context: PairwiseAsIdentityContext,
	mapping: PairwiseInstanceHandleLookupResult,
	internalSubjectId: string,
	grantSourceId: string,
	grantDeclarationVersion: string,
): Promise<void> {
	const authority = await context.resolveCanonicalSourceForInstance(
		mapping.internalId,
		internalSubjectId,
		grantDeclarationVersion,
	);
	if (!authority || typeof authority !== "object") {
		throw new PairwiseIdentityContextError(
			"Trusted source authority is missing for projected instance",
		);
	}
	requireString(authority.canonicalSourceId, "trusted canonical source ID");
	requireString(authority.declarationVersion, "source declaration version");
	if (!Array.isArray(authority.acceptedLegacySourceAliases)) {
		throw new PairwiseIdentityContextError(
			"Invalid accepted source alias authority",
		);
	}
	for (const alias of authority.acceptedLegacySourceAliases) {
		requireString(alias, "accepted legacy source alias");
	}
	if (
		mapping.retainedSourceId !== "" &&
		mapping.retainedSourceId !== authority.canonicalSourceId &&
		!authority.acceptedLegacySourceAliases.includes(mapping.retainedSourceId)
	) {
		throw new PairwiseIdentityContextError(
			"Retained source alias is not accepted by the source declaration",
		);
	}
	if (authority.canonicalSourceId !== grantSourceId) {
		throw new PairwiseIdentityContextError(
			"Persisted instance source does not match the projected grant source",
		);
	}
	if (authority.declarationVersion !== grantDeclarationVersion) {
		throw new PairwiseIdentityContextError(
			"Persisted instance declaration version does not match the projected grant",
		);
	}
}

function projectedGrants(
	target: PairwiseInstanceBindingTarget,
): readonly PairwiseAsGrantProjection[] {
	if (!target || typeof target !== "object") {
		throw new PairwiseIdentityContextError("Invalid binding target");
	}
	if (target.kind === "core") {
		if ("children" in target || "grants" in target || !target.grant) {
			throw new PairwiseIdentityContextError("Invalid Core binding target");
		}
		return [
			{
				grant: target.grant,
				resolvedInstances: target.resolvedInstances,
			},
		];
	}
	if (target.kind === "package") {
		if (
			"grant" in target ||
			"resolvedInstances" in target ||
			"grants" in target ||
			!Array.isArray(target.children) ||
			target.children.length === 0
		) {
			throw new PairwiseIdentityContextError("Invalid package binding target");
		}
		const grantIds = new Set<string>();
		for (const child of target.children) {
			if (!child || typeof child !== "object" || !child.grant) {
				throw new PairwiseIdentityContextError("Invalid package child grant");
			}
			requireString(child.grant.grant_id, "grant ID");
			if (grantIds.has(child.grant.grant_id)) {
				throw new PairwiseIdentityContextError(
					"Duplicate package child grant ID",
				);
			}
			grantIds.add(child.grant.grant_id);
		}
		return target.children;
	}
	throw new PairwiseIdentityContextError("Unknown binding target kind");
}

function requireString(value: unknown, name: string): asserts value is string {
	if (typeof value !== "string" || value.length === 0) {
		throw new PairwiseIdentityContextError(`Invalid ${name}`);
	}
}

function pairKey(stream: string, internalId: string): string {
	return JSON.stringify([stream, internalId]);
}
