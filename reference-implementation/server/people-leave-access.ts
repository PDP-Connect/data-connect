// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A person who leaves the server ends every permission they gave, so Core's rule for an owner's ending applies: keep or
 * delete for each one, no default, nothing ended until all are answered.
 */
import { approvalEndingWords, approvalSentenceName } from "@pdpp/display";
import {
	type AffectedGrant,
	endOwnerAccess,
	OwnerEndingError,
	type OwnerGrantRecord,
	reviewOwnerEnding,
} from "../operations/as-owner-endings/index.ts";
import { connectorDisplayNamesFromManifests, jsonObject } from "../lib/app-access.ts";
import { endAppAccess, getConnectorManifest, listRegisteredConnectorIds } from "./auth.ts";
import { canonicalConnectorKey } from "./connector-key.ts";
import { escapeHtml } from "./hosted-ui.ts";
import { ownerEndingDependencies } from "./owner-ending-host.ts";
import type { EndLeaverAccess, LeaverRefusal } from "./owner-people-routes.ts";
import type { PersonScope } from "./person-scope.ts";
import { listOwnerGrantsForEnding } from "./stores/owner-ending-storage.ts";

interface LeaverPermission extends AffectedGrant {
	readonly app: string;
	readonly source: string;
}

async function reviewLeaverAccess(scope: PersonScope): Promise<readonly LeaverPermission[]> {
	let records: readonly OwnerGrantRecord[] = [];
	const grants = await reviewOwnerEnding(
		{ action: "decommission" },
		{ listOwnerGrants: async () => (records = await listOwnerGrantsForEnding(scope)) },
	);
	if (grants.length === 0) return [];
	// A missing name is no reason to keep a person here: the list says "Data source" instead.
	const manifests = await listRegisteredConnectorIds()
		.then((ids) => Promise.all(ids.map((id) => getConnectorManifest(id))))
		.then((found) => found.filter((manifest) => manifest !== null) as { display_name?: string; source?: unknown }[])
		.catch(() => []);
	// A grant names its source by the manifest's source id; older ones by the connector's key.
	const names = new Map([
		...connectorDisplayNamesFromManifests(manifests),
		...manifests.flatMap((manifest) => {
			const id = jsonObject(jsonObject(manifest).source).id;
			return typeof id === "string" && manifest.display_name ? [[id, manifest.display_name] as const] : [];
		}),
	]);
	return grants.map((grant) => ({
		...grant,
		app: approvalSentenceName(records.find((record) => record.grant_id === grant.grant_id)?.client_name),
		source:
			(grant.source_id && (names.get(grant.source_id) ?? names.get(canonicalConnectorKey(grant.source_id) ?? ""))) || "Data source",
	}));
}

/**
 * The answers a leave request carries. A program sends `dispositions`; the page sends `answer:<grant>` fields. Either
 * may send `pdpp_disposition`, the person's one choice for every permission they did not answer separately.
 */
function leaveDispositions(
	body: Record<string, unknown> | undefined,
	grants: readonly LeaverPermission[],
): Record<string, unknown> {
	const forAll = body?.pdpp_disposition;
	const answers: Record<string, unknown> =
		forAll === "keep" || forAll === "delete"
			? Object.fromEntries(grants.filter((grant) => grant.disposition_required).map((grant) => [grant.grant_id, forAll]))
			: {};
	for (const [name, value] of Object.entries(body ?? {})) {
		if (name.startsWith("answer:")) answers[name.slice("answer:".length)] = value;
	}
	return { ...answers, ...jsonObject(body?.dispositions) };
}

async function endAll(
	scope: PersonScope,
	dispositions: Readonly<Record<string, unknown>>,
	requestId: string | undefined,
): Promise<{ complete: boolean }> {
	const host = {
		// Leaving deletes the person's event subscriptions and drops what is queued, so a revoke hook has nothing to do.
		applyRevokeSideEffects: async () => undefined,
		endAccess: endAppAccess,
		listOwnerGrants: listOwnerGrantsForEnding,
		warn: (error: unknown, message: string) => console.warn(message, error),
	};
	return await endOwnerAccess({ action: "decommission", dispositions }, ownerEndingDependencies(host, scope, requestId));
}

export const endLeaverAccess: EndLeaverAccess = async (scope, body, requestId) => {
	const grants = await reviewLeaverAccess(scope);
	if (grants.length === 0) return null;
	const ask = async (status: number, code: string, message: string): Promise<LeaverRefusal> => {
		const current = await reviewLeaverAccess(scope);
		return { code, message, question: (options) => renderLeaveQuestion(current, options), status };
	};
	try {
		const { complete } = await endAll(scope, leaveDispositions(body, grants), requestId);
		if (complete) return null;
		return await ask(409, "access_changed", "A new approval arrived while you were leaving. Check the list and choose again.");
	} catch (cause) {
		if (cause instanceof OwnerEndingError) return await ask(400, cause.code, cause.message);
		if ((cause as { code?: unknown }).code === "grant_lifecycle_history_unavailable") {
			return { code: "temporarily_unavailable", message: "Grant lifecycle history is unavailable", question: null, status: 503 };
		}
		throw cause;
	}
};

function choice(name: string, value: "keep" | "delete", statements: readonly string[]): string {
	return `<label class="hosted-ui-option"><input type="radio" name="${escapeHtml(name)}" value="${value}" />
<span class="hosted-ui-option-body"><span class="hosted-ui-option-title">${approvalEndingWords[value]}</span>${statements
		.map((statement) => `<span class="pdpp-caption">${escapeHtml(statement)}</span>`)
		.join("")}</span></label>`;
}

/** The question a browser gets: the complete list, one choice for all or one each, neither chosen beforehand. */
function renderLeaveQuestion(
	grants: readonly LeaverPermission[],
	options: { readonly csrfField: string; readonly date: (issuedAt: string) => string; readonly notice: string },
): string {
	const required = grants.filter((grant) => grant.disposition_required);
	const union = (value: "keep" | "delete") => [...new Set(required.flatMap((grant) => grant.options[value].statements))];
	const forAll = required.length
		? `<section class="hosted-ui-surface"><h2 class="pdpp-title">Use one answer for all</h2>
<div class="hosted-ui-option-group" role="radiogroup" aria-label="Use one answer for all">
${choice("pdpp_disposition", "keep", union("keep"))}
${choice("pdpp_disposition", "delete", union("delete"))}
</div></section>`
		: "";
	const list = (effect: "end" | "record", heading: string) => {
		const rows = grants.filter((grant) => grant.effect === effect);
		if (rows.length === 0) return "";
		return `<h2 class="pdpp-heading">${heading}</h2>${rows
			.map((grant) => {
				const title = `${grant.app}: ${grant.source}, allowed ${options.date(grant.issued_at)}`;
				const answer = grant.disposition_required
					? `<p class="pdpp-caption">Or answer for this one:</p>
<div class="hosted-ui-option-group" role="radiogroup" aria-label="${escapeHtml(title)}">
${choice(`answer:${grant.grant_id}`, "keep", [])}
${choice(`answer:${grant.grant_id}`, "delete", [])}
</div>`
					: `<p class="pdpp-caption">${grant.disposition === "keep" ? "You let it keep the data." : "Delete request already recorded."}</p>`;
				const warning = grant.warning ? `<p class="pdpp-caption">${escapeHtml(grant.warning)}</p>` : "";
				return `<section class="hosted-ui-surface"><h3 class="pdpp-title">${escapeHtml(title)}</h3>${answer}${warning}</section>`;
			})
			.join("\n")}`;
	};
	return `${options.notice ? `<p class="hosted-ui-approval-attention" role="alert">${escapeHtml(options.notice)}</p>` : ""}
<form class="hosted-ui-form" method="POST" action="/owner/people/leave">
${options.csrfField}
${forAll}
${list("end", "Access that ends now")}
${list("record", "Access that already ended")}
<div class="hosted-ui-actions"><button type="submit" class="hosted-ui-button" data-variant="primary">Leave this server</button>
<a href="/settings">Cancel</a></div>
</form>`;
}
