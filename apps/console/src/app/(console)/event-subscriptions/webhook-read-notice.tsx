// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { StateMark } from "../components/state-mark.tsx";
import { TryAgain, TRY_AGAIN_LABEL } from "../components/try-again.tsx";

export function WebhookReadNotice(props: { kind: "names" } | { kind: "detail" | "scope"; retryHref: string }) {
  if (props.kind === "names") {
    return <p role="alert"><StateMark tone="attention">App names could not be loaded.</StateMark> <TryAgain /></p>
  }

  const message = props.kind === "detail" ? "Could not load this webhook." : "Could not load scope for some webhooks."
  return <p role="alert"><StateMark tone="attention">{message} <a href={props.retryHref}>{TRY_AGAIN_LABEL}</a>.</StateMark></p>
}
