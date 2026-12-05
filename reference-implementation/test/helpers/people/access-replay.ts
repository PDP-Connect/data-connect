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
	/**
	 * A's own names that appear when A makes the same GET with her own
	 * credential. Empty means the world holds nothing there, so B getting none
	 * of A's names proves nothing. Only set for GET requests.
	 */
	readonly ownSaw: readonly string[];
	/** The status A gets for the same GET with her own credential. Only set for GET. */
	readonly ownStatus?: number;
	/** True when a mutation by B changed what A's own reads return. */
	readonly changedA: boolean;
	readonly leaked: readonly string[];
	readonly status: number | "error";
}

/** Only a guard so a hung request fails the replay instead of hanging it. */
const REQUEST_GUARD_MS = 8000;

/** Session-ending routes run last so they do not log B out of the rest. */
const SESSION_ENDING = /\/owner\/(logout|sessions|password\/change)/;

export async function replayRoutes(
	world: PeopleWorld,
	keys: readonly string[],
): Promise<Map<string, Replayed>> {
	const a = world.people.A;
	const asA = actAs(world, personActor(world, "A"));
	const asB = actAs(world, personActor(world, "B"));
	const tokenA = actAs(
		world,
		credentialActor("A", world.people.A.subject, "owner_token"),
	);
	const tokenB = actAs(
		world,
		credentialActor("B", world.people.B.subject, "owner_token"),
	);

	const adminPeople = await asA.as("/owner/people");
	const adminPerson = (adminPeople.body as { people?: { id: string; isAdmin: boolean }[] } | null)
		?.people?.find((person) => person.isAdmin);
	const ids: Record<string, string> = {
		personId: adminPerson?.id ?? "no-admin-person",
		clientId: a.app.clientId,
		connectionId: a.connectionId,
		connectorId: "gmail",
		connectorInstanceId: a.connectionId,
		deviceId: a.collector.deviceId,
		grantId: a.app.grantId,
		blob_id: a.blobId,
		revision: "1",
		id: a.recordKey,
		key: a.recordKey,
		runId: a.runs.finished,
		sourceInstanceId: a.collector.sourceInstanceId,
		stream: "messages",
		subscription_id: a.webhook.subscriptionId,
	};
	// A's own subscription on the resource server, so B's calls on that
	// listener have something of A's to find.
	const rsSubscription = await tokenA.rs("/v1/event-subscriptions", {
		body: { callback_url: "https://hook.example.invalid/a" },
		method: "POST",
	});
	const rsSubscriptionId =
		(rsSubscription.body as { subscription_id?: string } | null)
			?.subscription_id ?? "no-rs-subscription";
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

	const sessions = (await asA.as("/owner/sessions")).body as {
		bearers?: { id: string }[];
		sessions?: { id: string }[];
	};
	const sessionId = sessions.sessions?.[0]?.id ?? "x_unknown";
	const bearerId = sessions.bearers?.[0]?.id ?? "x_unknown";

	const needles = [
		rsSubscriptionId,
		a.app.clientId,
		sessionId,
		bearerId,
		a.pushEndpoint,
		approval.data?.[0]?.approval_id ?? "no-approval-id",
		trace?.trace_id ?? trace?.id ?? "no-trace-id",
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
		const path = template.replace(/:([A-Za-z_]+)/g, (_, name: string) =>
			name === "publicId"
				? template.includes("/bearers/")
					? bearerId
					: sessionId
				: name === "subscription_id" && listener === "RS"
					? rsSubscriptionId
					: (ids[name] ?? "x_unknown"),
		);
		let query = "";
		if (/^\/v1\/(streams|blobs|ingest)/.test(template)) {
			// A single record is selected by `instance_id`; the route refuses `connector_instance_id`. A's own
			// connection id is one her owner scope holds, so for B the same id is an instance he cannot see.
			query = method === "GET" && /\/records\/:id(\/field-window)?$/.test(template)
				? `connector_id=gmail&instance_id=${a.connectionId}`
				: connection;
			if (/records\/:id\/field-window/.test(template))
				query += "&field=subject";
			if (/\/aggregate$/.test(template)) query += "&metric=count";
		}
		if (/^\/v1\/search/.test(template)) query = "q=private";
		if (/^\/v1\/state\//.test(template))
			query = `connector_instance_id=${a.connectionId}`;
		if (/^\/_ref\/clients/.test(template)) query = "owner=true";
		if (/\/runs\/:runId\/observations/.test(template))
			query = `connector_id=gmail&connector_instance_id=${a.connectionId}`;
		if (template === "/_ref/dataset/size") query = "grain=connection";
		if (template === "/v1/blobs")
			query = `${connection}&record_key=attach_a_1&stream=attachments`;
		if (template === "/_ref/search")
			query = `q=${encodeURIComponent(a.runs.finished)}`;
		if (template === "/_ref/connectors") query = "limit=10";
		if (/^\/_ref\/(records\/timeline|explore\/records)$/.test(template))
			query = `${connection}&stream=messages`;
		const headers: Record<string, string> =
			/device-exporters\/(:deviceId|enroll)/.test(template)
				? { "X-PDPP-Collector-Protocol": a.collector.protocolVersion }
				: {};
		if (template === "/v1/blobs" && method === "POST")
			headers["Content-Type"] = "text/plain";
		let body: Record<string, unknown> | string | undefined =
			method === "GET" || method === "DELETE" ? undefined : {};
		if (method === "PATCH" && template === "/v1/event-subscriptions/:subscription_id")
			body = { enabled: false };
		else if (method === "PATCH")
			body = /^\/oauth\/register/.test(template)
				? { client_name: "renamed by b" }
				: { display_name: "renamed by b" };
		if (template === "/_ref/connections/:connectorInstanceId/static-secret-credential")
			body = { secret: "b-secret" };
		if (template === "/_ref/device-exporters/enrollment-codes")
			body = { connector_instance_id: a.connectionId };
		if (template === "/v1/owner/connections/:connectionId/config/revisions" && method === "POST")
			body = {
				base_epoch: 1,
				base_revision: 0,
				config: {},
				source_of_change: "b edits a",
			};
		if (template === "/v1/owner/connections/:connectionId/collection-scope" && method === "PUT")
			body = { source_roots: ["/home/b/edits-a"] };
		if (template === "/v1/blobs" && method === "POST") body = "bytes from b";
		if (template === "/v1/event-subscriptions" && method === "POST")
			body = { callback_url: "https://hook.example.invalid/b" };
		if (template === "/_ref/connectors/:connectorId/schedule" && method === "PUT")
			body = { enabled: true, interval_seconds: 3600 };
		if (template === "/_ref/web-push/subscriptions" && method === "POST")
			body = {
				subscription: {
					endpoint: a.pushEndpoint,
					keys: { auth: "YXV0aA", p256dh: "cDI1NmRo" },
				},
			};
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
			(({ DELETE: 3, GET: 0, POST: 1 } as Record<string, number>)[
				key.split(" ")[1] as string
			] ?? 2);
		return rank(x) - rank(y);
	});
	/** What A sees of her own things, without fields that move on every read. */
	async function snapshotA(): Promise<string> {
		const paths = [
			"/_ref/connections",
			`/_ref/connections/${a.connectionId}`,
			"/owner/sessions",
			"/_ref/web-push/subscriptions",
			"/_ref/event-subscriptions",
			"/_ref/schedules",
		];
		const volatile = /(_at|last|seen|expires|now)/i;
		// Some lists still show every person's rows (their own entries are red),
		// so a change B makes to B's own row must not count as a change to A.
		const mine = [
			rsSubscriptionId,
			a.connectionId,
			a.webhook.subscriptionId,
			a.pushEndpoint,
			a.collector.connectorInstanceId,
		];
		const text: string[] = [];
		for (const path of paths) {
			const response = await asA.as(path);
			const body = response.body as { data?: unknown[] } | null;
			const shown =
				body && Array.isArray(body.data)
					? {
							...body,
							data: body.data.filter((item) =>
								mine.some((id) => JSON.stringify(item).includes(id)),
							),
						}
					: response.body;
			text.push(
				`${path} ${response.status} ${JSON.stringify(shown, (key, value) => (volatile.test(key) ? undefined : value))}`,
			);
		}
		return text.join("\n");
	}

	const out = new Map<string, Replayed>();
	for (const key of ordered) {
		const { body, headers, listener, method, path } = request(key);
		const mutating = method !== "GET";
		const before = mutating ? await snapshotA() : "";
		const client = listener === "RS" ? tokenB.rs : asB.as;
		let guard: ReturnType<typeof setTimeout> | undefined;
		try {
			const response = await Promise.race([
				client(path, {
					...(body === undefined ? {} : { body }),
					headers,
					method,
				}),
				new Promise<never>((_, reject) => {
					guard = setTimeout(
						() => reject(new Error("timeout")),
						REQUEST_GUARD_MS,
					);
				}),
			]);
			clearTimeout(guard);
			let ownSaw: string[] = [];
			let ownStatus: number | undefined;
			if (method === "GET") {
				const own = await (listener === "RS" ? tokenA.rs : asA.as)(path, {
					headers,
					method,
				});
				ownStatus = own.status;
				ownSaw = needles.filter((needle) => own.text.includes(needle));
			}
			const ok = response.status >= 200 && response.status < 300;
			out.set(key, {
				changedA: mutating ? (await snapshotA()) !== before : false,
				...(ownStatus === undefined ? {} : { ownStatus }),
				ownSaw,
				leaked: ok
					? needles.filter((needle) => response.text.includes(needle))
					: [],
				status: response.status,
			});
		} catch (error) {
			clearTimeout(guard);
			if (process.env.PEOPLE_REPLAY_DEBUG)
				console.error("REPLAYERR", key, String(error));
			out.set(key, {
				changedA: false,
				leaked: [],
				ownSaw: [],
				status: "error",
			});
		}
	}
	return out;
}
