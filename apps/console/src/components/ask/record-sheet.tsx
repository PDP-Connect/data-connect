// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { CHAT_ACCESS_ENDED_NOTICE } from "../../lib/ask/harness/failure-words.ts";
import { RecordBody } from "@pdpp/brand-react";
import { createContext, useContext, useEffect, useRef, useState } from "react";
import { OpenExternalLink } from "../../app/(console)/components/open-external-link.tsx";
import type { AskHarness } from "../../lib/ask/harness/harness.ts";
import type { RecordRef } from "../../lib/ask/records/record-refs.ts";
import {
	type RecordRead,
	type RecordView,
	readRecord,
} from "../../lib/ask/records/read-record.ts";
import { usePersonDate } from "../../app/(console)/history/person-date-context.tsx";
import { recordRowText } from "./record-row-text.ts";

/** Lets a record row in the thread ask the page to open it, remembering which element to hand focus back to. */
export const OpenRecordContext = createContext<
	(record: RecordRef, trigger: HTMLElement) => void
>(() => undefined);
export const useOpenRecord = () => useContext(OpenRecordContext);

type Loaded =
	| { status: "loading" }
	| { status: "ok"; view: RecordView }
	| { status: "error"; message: string }
	| { status: "access-ended" };

const FOCUSABLE = "a[href], button:not([disabled])";

/**
 * One record, over the thread: a bottom sheet on a phone, a side panel from
 * md up. It reads the record once through the harness, shows its fields as
 * plain text, and links to Explore in a new tab. The chat underneath is never
 * navigated away from. Escape or the close control closes it and focus goes
 * back to the row that opened it.
 */
export function RecordSheet({
	harness,
	onClose,
	record,
}: {
	harness: AskHarness;
	onClose: () => void;
	record: RecordRef;
}) {
	// A read belongs to the record and harness it was made for; any other pair is loading again.
	const [read, setRead] = useState<{ harness: AskHarness; loaded: Loaded; record: RecordRef } | null>(null);
	const loaded: Loaded =
		read !== null && read.harness === harness && read.record === record ? read.loaded : { status: "loading" };
	const panel = useRef<HTMLElement>(null);
	const closeButton = useRef<HTMLButtonElement>(null);

	useEffect(() => {
		const controller = new AbortController();
		readRecord(harness, record, controller.signal).then((result: RecordRead) => {
			if (controller.signal.aborted || result.status === "discarded") {
				return;
			}
			setRead({ harness, loaded: result, record });
		});
		return () => controller.abort();
	}, [harness, record]);

	const { language } = usePersonDate();
	const { line, title } = recordRowText(
		record,
		loaded.status === "ok" ? loaded.view.displayAt : null,
		{ dateKnown: loaded.status !== "ok" || loaded.view.dateChecked, language },
	);

	useEffect(() => {
		closeButton.current?.focus();
	}, []);

	function onKeyDown(event: React.KeyboardEvent) {
		if (event.key === "Escape") {
			event.stopPropagation();
			onClose();
			return;
		}
		if (event.key !== "Tab" || !panel.current) {
			return;
		}
		const items = [...panel.current.querySelectorAll<HTMLElement>(FOCUSABLE)];
		const first = items[0];
		const last = items.at(-1);
		if (event.shiftKey && document.activeElement === first) {
			event.preventDefault();
			last?.focus();
		} else if (!event.shiftKey && document.activeElement === last) {
			event.preventDefault();
			first?.focus();
		}
	}

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: the backdrop only closes the dialog; Escape and the close control are the keyboard routes
		<div
			className="fixed inset-0 z-50 flex items-end bg-scrim md:items-stretch md:justify-end"
			data-ask-record-overlay=""
			onClick={(event) => {
				if (event.target === event.currentTarget) {
					onClose();
				}
			}}
			onKeyDown={onKeyDown}
		>
			<section
				aria-labelledby="ask-record-title"
				aria-modal="true"
				className="flex max-h-[85dvh] w-full flex-col rounded-t-2xl bg-background shadow-xl md:max-h-none md:w-[430px] md:rounded-none"
				data-ask-record-sheet=""
				ref={panel}
				role="dialog"
			>
				<div className="flex shrink-0 items-start justify-between gap-3 border-border border-b px-4 py-3">
					<h2
						className="min-w-0 break-words font-semibold text-xl leading-7"
						id="ask-record-title"
					>
						{title}
					</h2>
					<button
						aria-label="Close"
						className="inline-flex size-11 shrink-0 items-center justify-center rounded-md text-primary hover:bg-secondary"
						onClick={onClose}
						ref={closeButton}
						type="button"
					>
						<svg
							aria-hidden="true"
							fill="none"
							height="18"
							stroke="currentColor"
							strokeLinecap="round"
							strokeLinejoin="round"
							strokeWidth="1.5"
							viewBox="0 0 24 24"
							width="18"
						>
							<path d="m6 6 12 12M18 6 6 18" />
						</svg>
					</button>
				</div>
				<div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
					{line ? (
						<p className="mb-3 text-muted-foreground text-sm">{line}</p>
					) : null}
					<SheetBody loaded={loaded} stream={record.stream} />
				</div>
				<div className="flex shrink-0 justify-end border-border border-t px-4 py-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
					<OpenExternalLink
						className="inline-flex min-h-11 w-full items-center justify-center rounded-md border border-input px-4 font-medium text-sm hover:bg-secondary md:w-auto"
						href={record.href}
						rel="noopener noreferrer"
						target="_blank"
					>
						Open in Explore
					</OpenExternalLink>
				</div>
			</section>
		</div>
	);
}

function SheetBody({ loaded, stream }: { loaded: Loaded; stream: string }) {
	switch (loaded.status) {
		case "loading":
			return (
				<p className="text-muted-foreground text-sm" role="status">
					Opening…
				</p>
			);
		case "access-ended":
			return (
				<p className="text-sm" role="status">
					{CHAT_ACCESS_ENDED_NOTICE}
				</p>
			);
		case "error":
			return (
				<p className="text-sm" role="status">
					{loaded.message}
				</p>
			);
		default:
			return (
				<>
					{Object.keys(loaded.view.data).length === 0 ? (
						<p className="text-muted-foreground text-sm">
							This record has nothing to show here.
						</p>
					) : (
						<RecordBody data={loaded.view.data} stream={stream} />
					)}
					{loaded.view.note ? (
						<p className="mt-3 text-muted-foreground text-xs" role="note">
							{loaded.view.note}
						</p>
					) : null}
				</>
			);
	}
}
