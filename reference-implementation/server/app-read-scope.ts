// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { AsyncLocalStorage } from "node:async_hooks";

interface RequestScope {
  readonly signal: AbortSignal;
  readonly dataRead: boolean;
  appRead: boolean;
}

const scope = new AsyncLocalStorage<RequestScope | undefined>();

export function withResourceRequest<T>(signal: AbortSignal, dataRead: boolean, run: () => T): T {
  const parent = scope.getStore();
  return scope.run({
    signal: parent ? AbortSignal.any([parent.signal, signal]) : signal,
    dataRead,
    appRead: false,
  }, run);
}

/** Only the authentication gate can opt a request into the app pool. */
export function markResourceAppRead(): void {
  const request = scope.getStore();
  if (request?.dataRead) request.appRead = true;
}

export function appReadSignal(): AbortSignal | undefined {
  const request = scope.getStore();
  return request?.appRead ? request.signal : undefined;
}

/** Audit writes must complete even if the reader went away or could not borrow. */
export function withoutAppReadScope<T>(run: () => T): T {
  return scope.run(undefined, run);
}
