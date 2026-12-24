// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * An upload may take as long as it needs, while it makes progress.
 *
 * Node ends every request that has not arrived whole after five minutes, and Next
 * has no setting for that. The limit belongs to the HTTP server, not to one
 * request, so it is turned off there and kept here for all requests but uploads.
 * Node's limit for the head of a request (`headersTimeout`) stays.
 */

import { subscribe } from "node:diagnostics_channel";
import type { IncomingMessage, Server } from "node:http";
import type { Socket } from "node:net";
import { isUploadPath } from "./request-body.ts";

const REQUEST_MAX_MS = 5 * 60 * 1000;

interface RequestStart {
  readonly request: IncomingMessage;
  readonly server: Server;
  readonly socket: Socket;
}

export function allowLongUploads(maxMs: number = REQUEST_MAX_MS): void {
  subscribe("http.server.request.start", (message) => {
    const { request, server, socket } = message as RequestStart;
    server.requestTimeout = 0;
    limitArrival(request, socket, maxMs);
  });
}

function limitArrival(request: IncomingMessage, socket: Socket, maxMs: number): void {
  const isUpload = isUploadPath(request.url?.split("?")[0] ?? "");
  let arrived = socket.bytesRead;
  const timer = setInterval(() => {
    if (request.complete || socket.destroyed) {
      clearInterval(timer);
    } else if (isUpload && socket.bytesRead > arrived) {
      arrived = socket.bytesRead;
    } else {
      clearInterval(timer);
      socket.destroy();
    }
  }, maxMs);
  timer.unref();
  request.once("close", () => clearInterval(timer));
}
