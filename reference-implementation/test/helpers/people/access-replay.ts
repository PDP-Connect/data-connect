// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Replays "B acts on A's thing" against every route whose manifest entry says
 * `evidence: "replayed"`, and reports what the server said. B's session is
 * used for the authorization server and B's owner token for the resource
 * server. A route is a leak only when it answers 2xx and the answer contains
 * one of A's names; a 403 or 404 that echoes an id is a refusal.
 */

import { actAs, credentialActor, personActor } from "./actors.ts";
import type { PeopleWorld } from "./world.ts";

export interface Replayed {
	readonly leaked: readonly string[];
	readonly status: number | "error";
}

/** Session-ending routes run last so they do not log B out of the rest. */
const SESSION_ENDING = /\/owner\/(logout|sessions|password\/change)/;

export async function replayRoutes(
	world: PeopleWorld,
	keys: readonly string[],
): Promise<Map<string, Replayed>> {
	const a = world.people.A;
	const asA = actAs(world, personActor(world, "A"));
	const asB = actAs(world, personActor(world, "B"));
	const tokenB = actAs(
		world,
		credentialActor("B", world.people.B.subject, "owner_token"),
	);

	const ids: Record<string, string> = {
		clientId: a.app.clientId,
		connectionId: a.connectionId,
		connectorId: "gmail",
		connectorInstanceId: a.connectionId,
		deviceId: a.collector.deviceId,
		grantId: a.app.grantId,
		blob_id: a.blobId,
		id: a.recordKey,
		key: a.recordKey,
		runId: a.runs.finished,
		sourceInstanceId: a.collector.sourceInstanceId,
		stream: "messages",
		subscription_id: a.webhook.subscriptionId,
	};
	const approval = (await asA.as("/_ref/approvals")).body as {
		data?: { approval_id?: string }[];
	};
	if (approval.data?.[0]?.approval_id)
		ids.approvalId = approval.data[0].approval_id;
	const traces = (await asA.as("/_ref/traces")).body as {
		data?: { trace_id?: string; id?: string }[];
	};
	const trace = traces.data?.[0];
	if (trace) ids.traceId = trace.trace_id ?? trace.id ?? "";

	const needles = [
		a.connectionId,
		a.collector.connectorInstanceId,
		a.recordKey,
		"private to a",
		a.runs.running,
		a.runs.finished,
		a.webhook.subscriptionId,
		a.app.grantId,
		a.blobId,
		a.collector.deviceId,
	];
	const connection = `connector_id=gmail&connector_instance_id=${a.connectionId}`;

	function request(key: string) {
		const [listener, method, template] = key.split(" ") as [
			string,
			string,
			string,
		];
		const path = template.replace(
			/:([A-Za-z_]+)/g,
			(_, name: string) => ids[name] ?? "x_unknown",
		);
		let query = "";
		if (/^\/v1\/(streams|blobs|ingest)/.test(template)) {
			query = connection;
			if (/records\/:id\/field-window/.test(template))
				query += "&field=subject";
			if (/\/aggregate$/.test(template)) query += "&metric=count";
		}
		if (/^\/v1\/search/.test(template)) query = "q=private";
		if (/^\/v1\/state\//.test(template))
			query = `connector_instance_id=${a.connectionId}`;
		if (/^\/_ref\/clients/.test(template)) query = "owner=true";
		if (/\/runs\/:runId\/observations/.test(template))
			query = "connector_id=gmail";
		if (template === "/_ref/connectors") query = "limit=10";
		if (/^\/_ref\/(records\/timeline|explore\/records)$/.test(template))
			query = `${connection}&stream=messages`;
		const headers: Record<string, string> =
			/device-exporters\/(:deviceId|enroll)/.test(template)
				? { "X-PDPP-Collector-Protocol": a.collector.protocolVersion }
				: {};
		let body: Record<string, unknown> | undefined =
			method === "GET" || method === "DELETE" ? undefined : {};
		if (method === "PATCH") body = { display_name: "renamed by b" };
		if (/^\/v1\/state\//.test(template) && method === "PUT")
			body = { state: { x: 1 } };
		if (/web-push\/subscriptions/.test(template) && method === "DELETE")
			body = { endpoint: a.pushEndpoint };
		return {
			body,
			headers,
			listener,
			method,
			path: query ? `${path}?${query}` : path,
		};
	}

	const ordered = [...keys].sort((x, y) => {
		const rank = (key: string) =>
			(SESSION_ENDING.test(key) ? 10 : 0) +
			(key.split(" ")[1] === "GET" ? 0 : key.split(" ")[1] === "POST" ? 1 : 2);
		return rank(x) - rank(y);
	});
	const out = new Map<string, Replayed>();
	for (const key of ordered) {
		const { body, headers, listener, method, path } = request(key);
		const client = listener === "RS" ? tokenB.rs : asB.as;
		try {
			const response = await Promise.race([
				client(path, {
					...(body === undefined ? {} : { body }),
					headers,
					method,
				}),
				new Promise<never>((_, reject) =>
					setTimeout(() => reject(new Error("timeout")), 8000),
				),
			]);
			const ok = response.status >= 200 && response.status < 300;
			out.set(key, {
				leaked: ok
					? needles.filter((needle) => response.text.includes(needle))
					: [],
				status: response.status,
			});
		} catch {
			out.set(key, { leaked: [], status: "error" });
		}
	}
	return out;
}
