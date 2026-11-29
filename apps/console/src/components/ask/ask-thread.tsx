// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import {
	AssistantRuntimeProvider,
	AuiIf,
	ComposerPrimitive,
	MessagePrimitive,
	ThreadPrimitive,
	useAui,
	useAuiState,
	useLocalRuntime,
} from "@assistant-ui/react";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Exchange, ToolStep } from "../../lib/ask/harness/exchange.ts";
import type { AskHarness } from "../../lib/ask/harness/harness.ts";
import type { RecordRef } from "../../lib/ask/records/record-refs.ts";
import { DOWNLOAD_DECLINED_MESSAGE } from "../../lib/ask/engine/model-gate.ts";
import { AnswerFooter } from "./answer-footer.tsx";
import { AnswerMarkdown } from "./answer-markdown.tsx";
import { AnswerRecords, recordsFromSteps } from "./ask-record-row.tsx";
import { createAskChatAdapter } from "./ask-runtime.ts";
import { OpenRecordContext, RecordSheet } from "./record-sheet.tsx";
import { StepsView } from "./tool-step.tsx";
import { useKeyboardInset } from "./use-keyboard-inset.ts";

/**
 * The Ask chat: an assistant-ui thread over the agent harness. Mounts nowhere
 * by itself; the page that hosts it decides when it shows. Leaving the page
 * unmounts the thread and, with it, the conversation ("Chats aren't saved."),
 * so the harness is reset on mount to keep the two in step.
 */
export function AskThread({
	aboveComposer,
	blocked,
	harness,
	headerAction,
	onDownload,
	panel,
}: {
	/** Shown directly above the composer: the model download prompt and its progress. */
	aboveComposer?: ReactNode;
	/** Why Ask cannot take a question right now. The composer is disabled and this shows on the empty thread. */
	blocked?: ReactNode;
	harness: AskHarness;
	/** A control beside "New chat". */
	headerAction?: ReactNode;
	/** Starts the model download from a question that ended for lack of it; resolves true once the model is on the device. */
	onDownload?: () => Promise<boolean>;
	/** Replaces the thread while it is set; the conversation underneath is kept. */
	panel?: ReactNode;
}) {
	const adapter = useMemo(() => createAskChatAdapter(harness), [harness]);
	const runtime = useLocalRuntime(adapter);
	const inset = useKeyboardInset();
	return (
		<AssistantRuntimeProvider runtime={runtime}>
			<div
				className="mx-auto flex h-full min-h-0 w-full max-w-[900px] flex-col px-4 pt-3 md:px-8 md:pt-6"
				data-ask-thread=""
				style={{ paddingBottom: inset }}
			>
				<ThreadBody
					aboveComposer={aboveComposer}
					blocked={blocked}
					harness={harness}
					headerAction={headerAction}
					onDownload={onDownload}
					panel={panel}
				/>
			</div>
		</AssistantRuntimeProvider>
	);
}

function ThreadBody({
	aboveComposer,
	blocked,
	harness,
	headerAction,
	onDownload,
	panel,
}: {
	aboveComposer: ReactNode;
	blocked: ReactNode;
	harness: AskHarness;
	headerAction: ReactNode;
	onDownload: (() => Promise<boolean>) | undefined;
	panel: ReactNode;
}) {
	const aui = useAui();
	const epoch = useSyncExternalStore(
		harness.subscribe,
		() => harness.epoch,
		() => harness.epoch,
	);
	const [open, setOpen] = useState<{
		record: RecordRef;
		trigger: HTMLElement;
	} | null>(null);
	const openRecord = useCallback(
		(record: RecordRef, trigger: HTMLElement) => setOpen({ record, trigger }),
		[],
	);
	const returnFocusTo = useRef<HTMLElement | null>(null);
	const closeRecord = useCallback(() => {
		returnFocusTo.current = open?.trigger ?? null;
		setOpen(null);
	}, [open]);
	// Once the sheet is gone, hand focus back to the row that opened it.
	useEffect(() => {
		if (open === null && returnFocusTo.current?.isConnected) {
			returnFocusTo.current.focus();
		}
		if (open === null) {
			returnFocusTo.current = null;
		}
	}, [open]);
	// Start clean, and clear the thread whenever the host resets the harness.
	useEffect(() => {
		if (harness.exchanges.length > 0) {
			harness.reset();
		}
	}, [harness]);
	useEffect(() => {
		if (epoch > 0) {
			aui.thread().reset();
			setOpen(null);
		}
	}, [epoch, aui]);

	// One stable component type: a new one per render would remount every message, and the row that opened the sheet with it.
	const messageComponents = useMemo(
		() => ({
			AssistantMessage: () => (
				<AssistantMessage harness={harness} onDownload={onDownload} />
			),
			UserMessage,
		}),
		[harness, onDownload],
	);

	return (
		<OpenRecordContext.Provider value={openRecord}>
			<header className="flex shrink-0 flex-wrap items-center justify-between gap-x-3">
				<div className="flex items-center gap-2">
					<span className="rounded-sm bg-secondary px-1.5 py-0.5 text-[11px]">
						Experimental
					</span>
				</div>
				<div className="flex items-center gap-4">
					{headerAction}
					<button
						className="min-h-11 text-primary text-sm"
						onClick={() => harness.reset()}
						type="button"
					>
						New chat
					</button>
				</div>
			</header>
			{panel ? (
				<div className="min-h-0 flex-1 overflow-y-auto pb-4">{panel}</div>
			) : null}
			<ThreadPrimitive.Root
				className={`flex min-h-0 flex-1 flex-col ${panel ? "hidden" : ""}`}
			>
				<ThreadPrimitive.Viewport
					className="min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1 pb-4"
					autoScroll
				>
					<ThreadPrimitive.Empty>
						<div
							className="space-y-2 pt-12 text-muted-foreground text-sm"
							data-ask-empty=""
						>
							{blocked ? (
								<p className="text-foreground" data-ask-blocked="" role="status">
									{blocked}
								</p>
							) : null}
							<p>Chats aren't saved.</p>
						</div>
					</ThreadPrimitive.Empty>
					<ThreadPrimitive.Messages
						components={messageComponents}
					/>
				</ThreadPrimitive.Viewport>
				{aboveComposer}
				<Composer disabled={Boolean(blocked)} />
			</ThreadPrimitive.Root>
			{open ? (
				<RecordSheet
					harness={harness}
					onClose={closeRecord}
					record={open.record}
				/>
			) : null}
		</OpenRecordContext.Provider>
	);
}

function UserMessage() {
	return (
		<MessagePrimitive.Root className="mb-5 flex justify-end">
			<div className="max-w-[90%] whitespace-pre-wrap break-words rounded-lg bg-secondary px-4 py-3 text-[15px]">
				<MessagePrimitive.Parts />
			</div>
		</MessagePrimitive.Root>
	);
}

function AssistantMessage({
	harness,
	onDownload,
}: {
	harness: AskHarness;
	onDownload: (() => Promise<boolean>) | undefined;
}) {
	const aui = useAui();
	const exchangeId = useAuiState(
		(s) =>
			(s.message.metadata?.custom as { exchangeId?: string } | undefined)
				?.exchangeId,
	);
	const exchange = useSyncExternalStore(
		harness.subscribe,
		() => harness.exchanges.find((e) => e.id === exchangeId),
		() => undefined,
	);
	const first = exchange !== undefined && harness.exchanges[0]?.id === exchange.id;
	const resend = (question: string) =>
		aui.thread().append({
			content: [{ text: question, type: "text" }],
			role: "user",
		});
	return (
		<MessagePrimitive.Root className="mb-6" data-ask-answer="">
			{first ? (
				<p className="mb-3 text-muted-foreground text-sm" data-ask-caution="">
					Chat is new and can be wrong. Check the records under each answer.
				</p>
			) : null}
			{exchange ? (
				<ExchangeView
					exchange={exchange}
					onDownload={
						onDownload
							? async () => {
									if (await onDownload()) {
										resend(exchange.question);
									}
								}
							: undefined
					}
					onMark={(marked) => harness.mark(exchange.id, marked)}
					onRetry={() => resend(exchange.question)}
				/>
			) : null}
		</MessagePrimitive.Root>
	);
}

function ExchangeView({
	exchange,
	onDownload,
	onMark,
	onRetry,
}: {
	exchange: Exchange;
	onDownload: (() => void) | undefined;
	onMark: (marked: boolean) => void;
	onRetry: () => void;
}) {
	const steps = exchange.parts.filter(
		(part): part is ToolStep & { type: "tool" } => part.type === "tool",
	);
	const records = recordsFromSteps(steps);
	const running = exchange.status === "running";
	const words = notice(exchange, records.length > 0);
	return (
		<>
			{steps.length > 0 ? <StepsView running={running} steps={steps} /> : null}
			{exchange.parts.map((part, index) =>
				part.type === "text" ? (
					<AnswerMarkdown
						// biome-ignore lint/suspicious/noArrayIndexKey: parts are only ever appended, so an index is a stable identity
						key={`t${index}`}
						text={part.text}
					/>
				) : null,
			)}
			{running && exchange.parts.length === 0 ? (
				<p className="text-muted-foreground text-sm">Working…</p>
			) : null}
			{words ? (
				<p className="mb-3 text-sm" role="status">
					{words}
				</p>
			) : null}
			{exchange.status === "step-cap" ? (
				<>
					<AnswerRecords records={records} />
					<button
						className="min-h-11 text-primary text-sm"
						onClick={onRetry}
						type="button"
					>
						Try again
					</button>
				</>
			) : (
				<AnswerRecords records={records} />
			)}
			{exchange.status === "error" &&
			exchange.message === DOWNLOAD_DECLINED_MESSAGE &&
			onDownload ? (
				<button
					className="min-h-11 rounded-md border border-border bg-primary px-4 font-medium text-primary-foreground text-sm"
					onClick={onDownload}
					type="button"
				>
					Download
				</button>
			) : null}
			{running ? null : <AnswerFooter exchange={exchange} onMark={onMark} />}
		</>
	);
}

function notice(exchange: Exchange, foundRecords: boolean): string | null {
	switch (exchange.status) {
		case "access-ended":
			return "Chat's access ended. Sign in again to keep going.";
		case "step-cap":
			return foundRecords
				? `${exchange.message} Here's what I found:`
				: (exchange.message ?? null);
		case "error":
			return exchange.message ?? null;
		case "stopped":
			return "Stopped.";
		default:
			return null;
	}
}

function Composer({ disabled }: { disabled: boolean }) {
	return (
		<ComposerPrimitive.Root className="flex shrink-0 items-stretch gap-2 border-border border-t bg-background pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
			<ComposerPrimitive.Input
				aria-label="Message"
				disabled={disabled}
				className="min-h-11 min-w-0 flex-1 resize-none rounded-md border border-input bg-background px-3 py-2.5 text-base disabled:opacity-60"
				maxRows={5}
				placeholder="Message"
				rows={1}
			/>
			<AuiIf condition={(s) => s.thread.isRunning}>
				<ComposerPrimitive.Cancel className="min-h-11 min-w-[68px] rounded-md bg-primary px-4 font-medium text-primary-foreground text-sm">
					Stop
				</ComposerPrimitive.Cancel>
			</AuiIf>
			<AuiIf condition={(s) => !s.thread.isRunning}>
				<ComposerPrimitive.Send className="min-h-11 min-w-[68px] rounded-md bg-primary px-4 font-medium text-primary-foreground text-sm disabled:opacity-50">
					Send
				</ComposerPrimitive.Send>
			</AuiIf>
		</ComposerPrimitive.Root>
	);
}
