"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { createContext, useContext, type ReactNode } from "react";
import { DEFAULT_LANGUAGE, type PersonZone } from "./day-cut.ts";

/** The language and zone every date on the page is written in. The layout reads them once, on the server. */
export type PersonDateSettings = { language: string; zone: PersonZone };

const PersonDateContext = createContext<PersonDateSettings>({ language: DEFAULT_LANGUAGE, zone: 0 });

/**
 * Client components take their language and zone from here, not from the browser. The server wrote the first HTML
 * from the same two values, so the text a client renders on hydration is the text the server sent.
 */
export function PersonDateProvider({ children, settings }: { children: ReactNode; settings: PersonDateSettings }) {
  return <PersonDateContext.Provider value={settings}>{children}</PersonDateContext.Provider>;
}

export function usePersonDate(): PersonDateSettings {
  return useContext(PersonDateContext);
}
