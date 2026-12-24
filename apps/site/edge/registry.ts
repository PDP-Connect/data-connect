// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

// Read the published connector catalog from its registry, anonymously: a pull token, the manifest of the latest
// version, then its one layer. A browser cannot do this (the registry allows no cross-site reads), so the Worker
// does it for the page, and the refresh script does it for the committed copy.

import { type Catalog, trimCatalog } from "../src/app/catalog.ts";

const REGISTRY = "https://ghcr.io";
const REPOSITORY = "pdp-connect/connector-catalog";

export type FetchFn = (input: string, init?: { headers?: Record<string, string>; method?: "HEAD"; redirect?: "manual" }) => Promise<Response>;

async function json(fetchFn: FetchFn, url: string, headers: Record<string, string> = {}): Promise<unknown> {
  const response = await fetchFn(url, { headers });
  if (!response.ok) throw new Error(`registry: ${url} answered ${response.status}`);
  return response.json();
}

export async function fetchPublishedCatalog(fetchFn: FetchFn): Promise<Catalog> {
  const grant = await json(fetchFn, `${REGISTRY}/token?scope=repository:${REPOSITORY}:pull`);
  const token = (grant as { token?: unknown } | null)?.token;
  if (typeof token !== "string") throw new Error("registry: no pull token");
  const auth = { Authorization: `Bearer ${token}` };
  const manifest = await json(fetchFn, `${REGISTRY}/v2/${REPOSITORY}/manifests/latest`, { ...auth, Accept: "application/vnd.oci.image.manifest.v1+json" });
  const digest = (manifest as { layers?: { digest?: unknown }[] } | null)?.layers?.[0]?.digest;
  if (typeof digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error("registry: no catalog layer");
  return trimCatalog(await json(fetchFn, `${REGISTRY}/v2/${REPOSITORY}/blobs/${digest}`, auth));
}
