// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import {
  CLIENT_ADDRESS_HEADERS,
  FOR_REMOTE_REQUEST_HEADER,
  requestHeadersStayOnThisDevice,
} from "pdpp-reference-implementation/request-locality";
import { isListedConsoleRequestHost } from "./console-host.ts";

/**
 * Marks `outgoing`, a call the console makes to the server, as made for a
 * request from elsewhere when `incoming`, the request the console is serving,
 * does not stay on this device by the server's own rule
 * (`requestHeadersStayOnThisDevice`). The console's own connection to the
 * server is always loopback, so without the mark the server would count
 * every request the console serves as "this computer". A Host the setup does not
 * list never counts as this device either (`isListedConsoleRequestHost`).
 */
export function markIfFromElsewhere(outgoing: Headers, incoming: Headers, method: string): void {
  const fromThisDevice =
    isListedConsoleRequestHost(incoming.get("host") ?? "") &&
    requestHeadersStayOnThisDevice((name) => incoming.get(name) ?? undefined, method);
  if (!fromThisDevice) {
    outgoing.set(FOR_REMOTE_REQUEST_HEADER, "1");
  }
}

/**
 * The headers the console adds to a call it makes to the server on behalf of
 * the request it is serving: that request's host and the client addresses a
 * proxy reported, so the server judges the real request, and the
 * `x-pdpp-for-remote-request` marker when that request does not stay on this
 * device. The marker carries what the forwarded headers cannot (the Host when
 * a proxy also set X-Forwarded-Host, the browser's Origin), and it only ever
 * makes the call less local.
 *
 * X-Forwarded-Proto is not passed on: with it, a loopback-trusting server
 * would take the forwarded host as the call's own host for its host checks,
 * which this change does not intend.
 */
export function forwardingHeadersFor(incoming: Headers, method: string): Headers {
  const forwarding = new Headers();
  const host = incoming.get("x-forwarded-host") ?? incoming.get("host");
  if (host !== null) {
    forwarding.set("x-forwarded-host", host);
  }
  for (const name of ["forwarded", ...CLIENT_ADDRESS_HEADERS]) {
    const value = incoming.get(name);
    if (value !== null) {
      forwarding.set(name, value);
    }
  }
  markIfFromElsewhere(forwarding, incoming, method);
  return forwarding;
}
