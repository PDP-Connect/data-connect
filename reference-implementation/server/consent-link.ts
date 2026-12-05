// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The address the authorization server writes for a staged request's consent page. It is its own module so the
 * Console's tests can run the server's real writer without loading the whole server.
 */

export function defaultAsBaseUrl(): string {
  const bindHost = process.env.PDPP_BIND_HOST?.trim() || "127.0.0.1";
  const urlHost = bindHost.includes(":") && !bindHost.startsWith("[") ? `[${bindHost}]` : bindHost;
  return `http://${urlHost}:${process.env.AS_PORT || "7662"}`;
}

export function buildPendingConsentAuthorizationUrl(requestUri: string, opts: { baseUrl?: string } = {}): string {
  const baseUrl = opts.baseUrl || process.env.AS_PUBLIC_URL || defaultAsBaseUrl();
  return `${baseUrl}/consent?request_uri=${encodeURIComponent(requestUri)}`;
}
