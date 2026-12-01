// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * Name each record of a client's list page by the client's public handle. Only the record envelope changes:
 * the application payload (`data`, `expanded`) is left as the connector stored it, and the row's
 * self link names the handle, because the detail route reads by nothing else.
 */
export function withPublicRecordRows<T>(
	body: T,
	handlesByStoredId: ReadonlyMap<string, string>,
): T {
	const page = body as Record<string, unknown> | null;
	if (!page || !Array.isArray(page.data)) return body;
	const rows = page.data.map((row) => {
		if (!row || typeof row !== "object") return row;
		const record = row as Record<string, unknown>;
		const storedId = [record.connection_id, record.connector_instance_id, record.instance_id].find(
			(id): id is string => typeof id === "string" && id.length > 0,
		);
		const handle = storedId === undefined ? undefined : handlesByStoredId.get(storedId);
		const { connection_id: _c, connector_instance_id: _a, instance_id: _i, ...rest } = record;
		const published: Record<string, unknown> = {
			...rest,
			...(handle === undefined ? {} : { instance_id: handle }),
		};
		const links = record.links as { self?: unknown } | undefined;
		if (handle !== undefined && typeof links?.self === "string") {
			const self = new URL(links.self, "http://rs.invalid");
			for (const key of ["connection_id", "connector_instance_id"]) self.searchParams.delete(key);
			self.searchParams.set("instance_id", handle);
			published.links = { ...links, self: `${self.pathname}${self.search}` };
		}
		return published;
	});
	return { ...page, data: rows } as T;
}
