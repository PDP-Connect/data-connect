// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

"use client";

import { CHAT_ACCESS_ENDED_NOTICE } from "../../lib/ask/harness/failure-words.ts";
import { Button, buttonClass } from "../../app/(console)/components/button.tsx";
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
import type {
	Exchange,
	ToolStep,
} from "../../lib/ask/harness/exchange.ts";
import type { AskHarness } from "../../lib/ask/harness/harness.ts";
import type { RecordRef } from "../../lib/ask/records/record-refs.ts";
import { DOWNLOAD_DECLINED_MESSAGE } from "../../lib/ask/engine/model-gate.ts";
import { AnswerFooter } from "./answer-footer.tsx";
import { AnswerMarkdown } from "./answer-markdown.tsx";
import { AnswerRecords, recordsFromSteps } from "./ask-record-row.tsx";
import { recencyNote } from "../../lib/ask/records/recency-note.ts";
import { EMPTY_ANSWER_MESSAGE } from "../../lib/ask/harness/agent-loop.ts";
import { createAskChatAdapter } from "./ask-runtime.ts";
import { OpenRecordContext, RecordSheet } from "./record-sheet.tsx";
import { useFollowNewest } from "./follow-newest.ts";
import { StepsView, WorkingLine } from "./tool-step.tsx";
import { useKeyboardInset } from "./use-keyboard-inset.ts";

/**
 * The Ask chat: an assistant-ui thread over the agent harness. Mounts nowhere
 * by itself; the page that hosts it decides when it shows. Leaving the page
 * unmounts the thread and, with it, the conversation ("Chats aren't saved."),
 * so the harness is reset on mount to keep the two in step.
 */
export function AskThread({
	aboveComposer,
	awaitingDownload,
	blocked,
	harness,
	headerAction,
	loadProgress,
	onCompose,
	onDownload,
	panel,
	runsOn,
}: {
	/** Shown directly above the composer: the model download prompt and its progress. */
	aboveComposer?: ReactNode;
	/** The question is waiting for the person to choose Download or Not now: nothing is being worked out yet, so no "Working…" and no Stop. */
	awaitingDownload?: boolean;
	/** Why Ask cannot take a question right now. The composer is disabled and this shows on the empty thread. */
	blocked?: ReactNode;
	harness: AskHarness;
	/** A control beside "New chat". */
	headerAction?: ReactNode;
	/** How far the model's load into memory has got, 0 to 1; null when it is not loading. */
	loadProgress?: number | null;
	/** Starts the model download from a question that ended for lack of it; resolves true once the model is on the device. */
	onDownload?: () => Promise<boolean>;
	onCompose?: (() => void) | undefined;
	/** Replaces the thread while it is set; the conversation underneath is kept. */
	panel?: ReactNode;
	/** The graphics the model runs on, as the device check read it; "unknown" when it has not. */
	runsOn?: string;
}) {
	const adapter = useMemo(() => createAskChatAdapter(harness), [harness]);
	const runtime = useLocalRuntime(adapter);
	const inset = useKeyboardInset();
	return (
		<AssistantRuntimeProvider runtime={runtime}>
			<div
				className="flex h-full min-h-0 w-full flex-col"
				data-ask-thread=""
				style={{ paddingBottom: inset }}
			>
				<ThreadBody
					aboveComposer={aboveComposer}
					awaitingDownload={Boolean(awaitingDownload)}
					blocked={blocked}
					harness={harness}
					headerAction={headerAction}
					loadProgress={loadProgress ?? null}
					onCompose={onCompose}
					onDownload={onDownload}
					panel={panel}
					runsOn={runsOn}
				/>
			</div>
		</AssistantRuntimeProvider>
	);
}

function ThreadBody({
	aboveComposer,
	awaitingDownload,
	blocked,
	harness,
	headerAction,
	loadProgress,
	onCompose,
	onDownload,
	panel,
	runsOn,
}: {
	aboveComposer: ReactNode;
	awaitingDownload: boolean;
	blocked: ReactNode;
	harness: AskHarness;
	headerAction: ReactNode;
	loadProgress: number | null;
	onCompose: (() => void) | undefined;
	onDownload: (() => Promise<boolean>) | undefined;
	panel: ReactNode;
	runsOn: string | undefined;
}) {
	const aui = useAui();
	const running = useAuiState((s) => s.thread.isRunning);
	const { content, end, onScroll: onFollowScroll, viewport } = useFollowNewest(running);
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
		}
	}, [epoch, aui]);
	// A reset closes the open sheet in the same render, so it never shows over the cleared thread.
	const [sheetEpoch, setSheetEpoch] = useState(epoch);
	if (sheetEpoch !== epoch) {
		setSheetEpoch(epoch);
		if (epoch > 0) {
			setOpen(null);
		}
	}

	// One stable component type: a new one per render would remount every message, and the row that opened the sheet with it.
	const messageComponents = useMemo(
		() => ({
			AssistantMessage: () => (
				<AssistantMessage
					awaitingDownload={awaitingDownload}
					harness={harness}
					loadProgress={loadProgress}
					onDownload={onDownload}
					runsOn={runsOn}
				/>
			),
			UserMessage,
		}),
		[awaitingDownload, harness, loadProgress, onDownload, runsOn],
	);

	return (
		<OpenRecordContext.Provider value={openRecord}>
			<header className="flex shrink-0 flex-wrap items-center justify-between gap-x-3">
				<div className="flex items-center gap-2">
					<span className="rr-g-text-small rounded-sm bg-secondary px-1.5 py-0.5">
						Experimental
					</span>
				</div>
				<div className="flex min-w-0 flex-wrap items-center justify-end gap-x-4">
					{headerAction}
					<Button tone="link"
						className="rr-g-text-body min-h-11 text-primary"
						onClick={() => harness.reset()}
						type="button"
					>
						New chat
					</Button>
				</div>
			</header>
			{panel ? (
				<div className="min-h-0 flex-1 overflow-y-auto pb-4">{panel}</div>
			) : null}
			<ThreadPrimitive.Root
				className={`flex min-h-0 flex-1 flex-col ${panel ? "hidden" : ""}`}
			>
				<ThreadPrimitive.Viewport
					autoScroll={false}
					className="rr-g-wrap-anywhere relative min-h-0 flex-1 overflow-y-auto overscroll-contain pb-4 data-[scrolled]:[mask-image:linear-gradient(to_bottom,transparent_1rem,black_1.25rem)]"
					data-ask-viewport=""
					onScroll={(event) => {
						event.currentTarget.toggleAttribute(
							"data-scrolled",
							event.currentTarget.scrollTop > 0,
						);
						onFollowScroll();
					}}
					ref={viewport}
				>
					<p
						className="rr-g-text-body mb-4 text-muted-foreground"
						data-ask-caution=""
					>
						Chat is new and can be wrong. Check the records under each answer.
					</p>
					<ThreadPrimitive.Empty>
						<div
							className="rr-g-text-body space-y-2 pt-12 text-muted-foreground"
							data-ask-empty=""
						>
							{blocked ? (
								<p className="text-foreground" data-ask-blocked="" role="status">
									{blocked}
								</p>
							) : null}
							<p>Chats aren’t saved.</p>
						</div>
					</ThreadPrimitive.Empty>
					<div ref={content}>
						<ThreadPrimitive.Messages
							components={messageComponents}
						/>
					</div>
					<AuiIf condition={(s) => !s.thread.isEmpty}>
						{/* Room below the last answer, so a new question can sit at the top of the view. */}
						<div aria-hidden="true" className="h-[50dvh] shrink-0" ref={end} />
					</AuiIf>
				</ThreadPrimitive.Viewport>
				{aboveComposer}
				<Composer awaiting={awaitingDownload} disabled={Boolean(blocked)} onCompose={onCompose} />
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
	// A question that has just been sent goes to the top of the view; the answer grows below it.
	const ref = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
		ref.current?.scrollIntoView?.({
			behavior: reduced ? "auto" : "smooth",
			block: "start",
		});
	}, []);
	return (
		<MessagePrimitive.Root
			className="rr-g-text-body mb-5 flex justify-end"
			data-ask-question=""
			ref={ref}
			style={{ scrollMarginTop: "var(--scale-20)" }}
		>
			<div className="rr-g-text-body max-w-[90%] whitespace-pre-wrap break-words rounded-lg bg-secondary px-4 py-3">
				<MessagePrimitive.Parts />
			</div>
		</MessagePrimitive.Root>
	);
}

function AssistantMessage({
	awaitingDownload,
	harness,
	loadProgress,
	onDownload,
	runsOn,
}: {
	awaitingDownload: boolean;
	harness: AskHarness;
	loadProgress: number | null;
	onDownload: (() => Promise<boolean>) | undefined;
	runsOn: string | undefined;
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
	const resend = (question: string) =>
		aui.thread().append({
			content: [{ text: question, type: "text" }],
			role: "user",
		});
	return (
		<MessagePrimitive.Root className="mb-6" data-ask-answer="">
			{exchange ? (
				<ExchangeView
					awaitingDownload={awaitingDownload}
					exchange={exchange}
					loadProgress={loadProgress}
					onDownload={
						onDownload
							? async () => {
									if (await onDownload()) {
										resend(exchange.question);
									}
								}
							: undefined
					}
					onContinue={() => resend("Continue")}
					onMark={(marked) => harness.mark(exchange.id, marked)}
					onRetry={() => resend(exchange.question)}
					runsOn={runsOn}
				/>
			) : null}
		</MessagePrimitive.Root>
	);
}

function ExchangeView({
	awaitingDownload,
	exchange,
	loadProgress,
	onDownload,
	onContinue,
	onMark,
	onRetry,
	runsOn,
}: {
	awaitingDownload: boolean;
	exchange: Exchange;
	loadProgress: number | null;
	onContinue: () => void;
	onDownload: (() => void) | undefined;
	onMark: (marked: boolean) => void;
	onRetry: () => void;
	runsOn: string | undefined;
}) {
	const steps = exchange.parts.filter(
		(part): part is ToolStep & { type: "tool" } => part.type === "tool",
	);
	const records = recordsFromSteps(steps);
	// What the model wrote before its last tool call ("Searching your records.") is part of the trace, and so is all its thinking; the answer is the words that follow the last call.
	const lastStep = exchange.parts.findLastIndex((part) => part.type === "tool");
	const lead = exchange.parts.filter(
		(part, index) => index <= lastStep || part.type === "reasoning",
	);
	const answer = exchange.parts.filter(
		(part, index) => index > lastStep && part.type === "text",
	);
	const running = exchange.status === "running";
	const emptyAnswer =
		exchange.status === "error" && exchange.message === EMPTY_ANSWER_MESSAGE;
	const note = recencyNote(exchange);
	const words =
		emptyAnswer && records.length > 0
			? `${EMPTY_ANSWER_MESSAGE} Here’s what I found:`
			: notice(exchange, records.length > 0);
	return (
		<>
			{exchange.droppedEarlier ? (
				<p
					className="rr-g-second"
					data-ask-memory-note=""
					role="status"
				>
					Earlier messages are no longer in the model’s memory.
				</p>
			) : null}
			{lead.length > 0 ? (
				<StepsView
					answering={answer.some(
						(part) => part.type === "text" && part.text.trim().length > 0,
					)}
					folded={exchange.status === "answered"}
					parts={lead}
					running={running}
					unfinished={!running && exchange.status !== "answered"}
				/>
			) : null}
			{answer.map((part, index) =>
				part.type === "text" ? (
					<AnswerMarkdown
						// biome-ignore lint/suspicious/noArrayIndexKey: parts are only ever appended, so an index is a stable identity
						key={`t${index}`}
						text={part.text}
					/>
				) : null,
			)}
			{running && exchange.parts.length === 0 && !awaitingDownload ? (
				<WorkingLine loadProgress={loadProgress} />
			) : null}
			{words || note ? (
				<p className="rr-g-text-body mb-3" role="status">
					{words}
					{note ? (
						<span className="block text-muted-foreground" data-ask-note="">
							{note}
						</span>
					) : null}
				</p>
			) : null}
			{exchange.status === "cut-off" ? (
				<Button tone="link"
					className="min-h-11"
					onClick={onContinue}
					type="button"
				>
					Continue
				</Button>
			) : null}
			{exchange.status === "step-cap" ||
			(exchange.status === "error" &&
				exchange.message !== DOWNLOAD_DECLINED_MESSAGE) ? (
				<>
					<AnswerRecords records={records} />
					<Button tone="link"
						className="rr-g-text-body min-h-11 text-primary"
						onClick={onRetry}
						type="button"
					>
						Try again
					</Button>
				</>
			) : (
				<AnswerRecords records={records} />
			)}
			{exchange.status === "error" &&
			exchange.message === DOWNLOAD_DECLINED_MESSAGE &&
			onDownload ? (
				<button
					className="rr-g-text-body min-h-11 rounded-md border border-border bg-primary px-4 font-medium text-primary-foreground"
					onClick={onDownload}
					type="button"
				>
					Download
				</button>
			) : null}
			{running ? null : <AnswerFooter exchange={exchange} onMark={onMark} runsOn={runsOn} />}
		</>
	);
}

function notice(exchange: Exchange, foundRecords: boolean): string | null {
	switch (exchange.status) {
		case "access-ended":
			return exchange.message ?? CHAT_ACCESS_ENDED_NOTICE;
		case "step-cap":
			return foundRecords
				? `${exchange.message} Here’s what I found:`
				: (exchange.message ?? null);
		case "error":
			return exchange.message ?? null;
		case "cut-off":
			return "The answer was cut off.";
		case "stopped":
			return "Stopped.";
		default:
			return null;
	}
}

const COMPOSER_ACTION_SIZE = "min-h-11 min-w-[68px]";
const SEND_BUTTON = buttonClass({ className: COMPOSER_ACTION_SIZE, tone: "filled" });
/** Stop is not the screen's main action (GRAMMAR.md §5), so it is outlined. */
const STOP_BUTTON = buttonClass({ className: COMPOSER_ACTION_SIZE, tone: "outlined" });

function Composer({
	awaiting,
	disabled,
	onCompose,
}: {
	awaiting: boolean;
	disabled: boolean;
	onCompose: (() => void) | undefined;
}) {
	const hasDraft = useAuiState((s) => Boolean(s.composer.text.trim()));
	const attempted = useRef(false);
	useEffect(() => {
		if (!hasDraft) {
			attempted.current = false;
		} else if (!attempted.current && onCompose && document.visibilityState === "visible") {
			attempted.current = true;
			onCompose();
		}
	}, [hasDraft, onCompose]);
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
			{awaiting ? (
				<button className={SEND_BUTTON} data-slot="button" data-tone="filled" disabled type="button">
					Send
				</button>
			) : (
				<>
					<AuiIf condition={(s) => s.thread.isRunning}>
						<ComposerPrimitive.Cancel className={STOP_BUTTON} data-slot="button" data-tone="outlined">
							Stop
						</ComposerPrimitive.Cancel>
					</AuiIf>
					<AuiIf condition={(s) => !s.thread.isRunning}>
						<ComposerPrimitive.Send
							className={SEND_BUTTON}
							data-slot="button"
							data-tone="filled"
						>
							Send
						</ComposerPrimitive.Send>
					</AuiIf>
				</>
			)}
		</ComposerPrimitive.Root>
	);
}
