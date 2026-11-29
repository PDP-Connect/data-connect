"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { NavItem } from "@pdpp/brand-react";
import { MessageSquare } from "lucide-react";
import { createContext, type ReactNode, useContext } from "react";

const ASK_NAV_ITEM: NavItem = {
	href: "/chat",
	icon: MessageSquare,
	label: "Chat",
};
const ASK_NAV_ITEMS: NavItem[] = [ASK_NAV_ITEM];

const AskNavContext = createContext(false);

/** Tells the shell whether this deployment has Ask on. The server layout reads the flag; the shell is a client component. */
export function AskNavProvider({
	children,
	enabled,
}: {
	children: ReactNode;
	enabled: boolean;
}) {
	return (
		<AskNavContext.Provider value={enabled}>{children}</AskNavContext.Provider>
	);
}

/** The nav entries Ask adds to the shell: one when Ask is on, none otherwise. */
export function useAskNavItems(): NavItem[] | undefined {
	return useContext(AskNavContext) ? ASK_NAV_ITEMS : undefined;
}
