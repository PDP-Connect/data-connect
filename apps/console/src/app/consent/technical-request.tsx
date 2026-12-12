// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { Typed } from "@pdpp/brand-react";
import styles from "./technical-request.module.css";

/** The request as the app sent it, for whoever is helping with a problem. */
export function TechnicalRequest({ value }: { value: unknown }) {
  return (
    <Typed as="pre" className={styles.request}>
      {JSON.stringify(value, null, 2)}
    </Typed>
  );
}
