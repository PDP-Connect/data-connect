// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { StateMark } from "../components/state-mark.tsx";

export function ConnectorDetailsNotice() {
  return (
    <p role="status">
      <StateMark tone="attention">Connector details could not be loaded.</StateMark>
    </p>
  );
}
