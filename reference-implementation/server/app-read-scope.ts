// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { AsyncLocalStorage } from "node:async_hooks";

interface RequestScope {
  readonly signal: AbortSignal;
  readonly dataRead: boolean;
  appRead: boolean;
}

const scope = new AsyncLocalStorage<RequestScope | undefined>();

export const APP_READ_BUSY_CODE = "app_read_busy";
export const APP_READ_BUSY_MESSAGE = "The server is busy reading records. Try again shortly.";

/** Rebuild the public answer without including backend messages or arbitrary fields. */
export function appReadBusyError(cause?: unknown) {
  return Object.assign(new Error(APP_READ_BUSY_MESSAGE, { cause }), {
    code: APP_READ_BUSY_CODE,
    retry_after_seconds: 5,
  });
}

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
