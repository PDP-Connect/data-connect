"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { IcSelect } from "@pdpp/brand-react";
import { useTheme } from "@pdpp/operator-ui/components/theme/theme-provider";
import { useSyncExternalStore } from "react";
import { Row } from "../components/row.tsx";

const choices = [
  { label: "System", value: "system" },
  { label: "Light", value: "light" },
  { label: "Dark", value: "dark" },
] as const;
const noSubscription = () => () => {};
const client = () => true;
const server = () => false;

export function AppearanceSetting() {
  const { theme, setTheme } = useTheme();
  const mounted = useSyncExternalStore(noSubscription, client, server);
  return <Row name="Appearance" action={<IcSelect aria-label="Appearance" disabled={!mounted}
    onValueChange={(choice) => { if (choice === "system" || choice === "light" || choice === "dark") setTheme(choice); }}
    options={choices} value={mounted ? theme : "system"} />} />;
}
