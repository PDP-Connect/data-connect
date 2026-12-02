// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { isConnectRequestId } from "../lib/connect-request-id.ts";

export function refusedRequestHref(approvalId: string | undefined): string {
  return isConnectRequestId(approvalId) ? `/grants?refused_request=${approvalId}` : "/grants";
}
