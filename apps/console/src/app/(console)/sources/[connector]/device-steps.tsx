"use client";
// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button } from "../../components/button.tsx";
import { DEVICE_STEPS_LABEL } from "../../lib/source-status-words.ts";

export function DeviceSteps({ children, panelTargetId }: { children: ReactNode; panelTargetId?: string }) {
	const [open, setOpen] = useState(false);
	const panel = open ? <div aria-label="What to do on that computer" className="mt-3 w-full min-w-0 max-w-full rounded-md border border-border p-4" role="dialog">
		{children}
		<Button tone="outlined" onClick={() => setOpen(false)} type="button">Close</Button>
	</div> : null;
	const target = open && panelTargetId ? document.getElementById(panelTargetId) : null;
	return (
		<div className="min-w-0 max-w-full">
			<Button tone="filled" aria-expanded={open} onClick={() => setOpen(true)} type="button">
				{DEVICE_STEPS_LABEL}
			</Button>
			{target ? createPortal(panel, target) : panel}
		</div>
	);
}
