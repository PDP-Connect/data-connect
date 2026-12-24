"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { formatCount } from "@pdpp/display/plain-words";
import { recordsKept } from "@pdpp/display/standing-words";
import { usePersonDate } from "../../history/person-date-context.tsx";
import { PendingButton } from "../../components/pending-button.tsx";
import { IcInput } from "@pdpp/brand-react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Suspense, use, useEffect, useId, useRef, useState, useTransition, type ReactNode, type Ref } from "react";
import { WentWrong } from "../add/connect-parts.tsx";
import { keptSecretWord } from "../../lib/saved-secret-words.ts";
import {
	resetAndSyncConnectionAction,
	removeConnectionInPlaceAction,
} from "./actions.ts";
import { APP_ACCESS_REMOVAL_FAILED } from "../../apps/app-action-words.ts";
import {
	ACTION_ERROR_COPY,
	REMOVE_ERASE_LABEL,
	REMOVE_ERASE_SUBMIT_LABEL,
	REMOVE_KEEP_CHOICE,
	REMOVE_RECORDS_QUESTION,
	removeSourceConsequence,
	removeSourceLabel,
} from "./source-detail-copy.ts";
import { Field } from "../../components/field.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { Button } from "../../components/button.tsx";
import { dataHomePhrase, type DataHome } from "../add/data-home.ts";
import { preserveRemovalConfirmation } from "../preserve-removal-confirmation.ts";
import { REMOVE_KEEP_LABEL } from "../sources-copy.ts";

interface Props {
	appNames?: Promise<readonly string[] | null>;
	/** Which part to draw: the reset row (in Manage), the Remove group, or both (default). */
	section?: "manage" | "remove" | "both";
	dataHome?: DataHome;
	activeRunId?: string | null;
	connectionId: string | null;
	displayName: string;
  serviceName?: string;
  firstCopy?: boolean;
  removeName?: string;
  /** What the source saved ("username_password", a key…): the noun in "Your records and <noun> are kept". */
  credentialKind?: string | null;
	error?: string;
	message?: string;
	setupFailed?: boolean;
  inactive?: boolean;
  neverConnected?: boolean;
  /** The source was made from files the person uploaded. */
  uploaded?: boolean;
  /** The connector is not installed: nothing that has to run it can start. */
  connectorNotInstalled?: boolean;
	initialDialog?: "reset" | "disconnect" | "delete";
}

export const sourceRemovalCopy = {
	reset: (name: string, credentialKind?: string | null, firstCopy = false) =>
		`${firstCopy ? `Copies all of ${name} for the first time.` : `Starts over and copies all of ${name} again.`} Your records and ${keptSecretWord(credentialKind)} are kept while it runs.`,
	disconnect: (name: string, appNames: readonly string[] | null, language = "en-US") => {
		const kept = `Stops syncing and signs DataConnect out of ${name}. ${recordsKept(language)} `;
		if (appNames === null) return `${kept}Apps that can read them still can.`;
		if (appNames.length === 0) return `${kept}Apps can no longer read them from DataConnect.`;
		const readers = appNames.length <= 2 ? appNames.join(" and ") : `${formatCount(appNames.length, language)} apps`;
		return <>{kept}{readers} can still read them. You can end that under <Link className="text-primary hover:underline" href="/apps">Apps</Link>.</>;
	},
	delete: (name: string, home: DataHome) =>
		`Deletes DataConnect’s saved copy for ${name} ${home === "desktop" ? "on the computer running DataConnect" : dataHomePhrase(home)}. This cannot be undone. Apps keep any copies they already took, but stop receiving future records from this account.`,
};

export function ConnectionDangerZone({
	appNames,
	section = "both",
	dataHome = "server",
	activeRunId = null,
	connectionId,
	displayName,
  serviceName = displayName,
  firstCopy = false,
  removeName = displayName,
  credentialKind,
	error,
	message,
	setupFailed = false,
  inactive = false,
  neverConnected = false,
  uploaded = false,
  connectorNotInstalled = false,
	initialDialog,
}: Props) {
	if (connectionId === null) {
		return section === "manage" ? null : (
			<div data-testid="danger-zone" id="danger-zone">
				{error ? <ActionFeedback message={error} tone="error" /> : null}
				{message ? <ActionFeedback message={message} tone="success" /> : null}
			</div>
		);
	}
	// GRAMMAR.md 4: "Copy everything again" is a row in Manage; Remove is its own group, last, its
	// rows in the danger colour where they erase something, each with its consequence as the second line.
	const reset = setupFailed || inactive ? null : connectorNotInstalled ? (
		<p className="rr-g-second">Copying everything{firstCopy ? "" : " again"} needs {serviceName} to be installed again first.</p>
	) : (
		<ResetSourceForm
			connectionId={connectionId}
			displayName={displayName}
			serviceName={serviceName}
			firstCopy={firstCopy}
			credentialKind={credentialKind}
			initialOpen={initialDialog === "reset"}
		/>
	);
	const remove = (
		<RowGroup id="danger-zone" label="Remove">
			{error ? <ActionFeedback message={error} tone="error" /> : null}
			{message ? <ActionFeedback message={message} tone="success" /> : null}
			<RemoveForm
				appNames={appNames}
				canKeep={!(setupFailed || inactive)}
				dataHome={dataHome}
				neverConnected={neverConnected}
				uploaded={uploaded}
				activeRunId={activeRunId}
				connectionId={connectionId}
				displayName={displayName}
				removeName={removeName}
				serviceName={serviceName}
				initialOpen={initialDialog === "disconnect" || initialDialog === "delete"}
				initialChoice={initialDialog === "delete" ? "erase" : "keep"}
			/>
		</RowGroup>
	);
	if (section === "manage") return reset;
	if (section === "remove") return <div data-testid="danger-zone">{remove}</div>;
	return (
		<div data-testid="danger-zone">
			{reset}
			{remove}
		</div>
	);
}

function ActionRow({
	id,
	label,
	sentence,
	onClick,
	children,
  open,
  destructive = false,
}: {
  id?: string;
  open: boolean;
  destructive?: boolean;
	label: string;
	sentence: string;
	onClick: () => void;
	children?: ReactNode;
}) {
	return (
		<Row expanded={open} id={id} label="action" name={label} onClick={onClick} second={open ? undefined : sentence} tone={destructive ? "danger" : undefined}>
			{children}
		</Row>
	);
}

function ActionQuestion({
	dialogRef,
	heading,
	label,
	question = `${label}?`,
	sentence,
	onCancel,
	children,
}: {
	dialogRef?: Ref<HTMLDivElement>;
	heading?: string;
	label: string;
	/** What the panel asks. The panel can ask a different question from its row. */
	question?: string;
	sentence: string;
	onCancel: () => void;
	children: ReactNode;
}) {
	const id = useId();
	return (
		<div
			aria-describedby={heading ? `${id}-sentence ${id}-question` : `${id}-sentence`}
			aria-labelledby={`${id}-title`}
			className="rr-g-stack"
			onKeyDown={(event) => {
				if (event.key === "Escape") onCancel();
			}}
			ref={dialogRef}
			role="alertdialog"
			tabIndex={-1}
		>
			<p className="rr-g-value" id={`${id}-title`}>
				{heading ?? question}
			</p>
			<p className="rr-g-second" id={`${id}-sentence`}>
				{sentence}
			</p>
			{heading ? <p id={`${id}-question`}>{question}</p> : null}
			{children}
		</div>
	);
}

function QuestionButtons({ children, onCancel }: { children: ReactNode; onCancel: () => void }) {
  return <div className="rr-g-buttons">
    {children}
    <Button tone="outlined" onClick={onCancel} type="button">Cancel</Button>
  </div>;
}

function ResetSourceForm({
	connectionId,
	displayName,
  serviceName = displayName,
  credentialKind,
  firstCopy,
	initialOpen,
}: {
	connectionId: string;
	displayName: string;
  serviceName?: string;
  credentialKind?: string | null;
  firstCopy: boolean;
	initialOpen: boolean;
}) {
	const router = useRouter();
	const [open, setOpen] = useState(initialOpen);
	const [message, setMessage] = useState<{
		text: string;
		tone: "error" | "success";
	} | null>(null);
	const [isPending, startTransition] = useTransition();
	const label = firstCopy ? "Copy everything" : "Copy everything again";
	const sentence = sourceRemovalCopy.reset(serviceName, credentialKind, firstCopy);
	return (
		<ActionRow label={label} sentence={sentence} open={open} onClick={() => setOpen(true)}>
			{open ? (
				<ActionQuestion
					label={label}
					sentence={sentence}
					onCancel={() => setOpen(false)}
				>
					<QuestionButtons onCancel={() => setOpen(false)}><Button tone="filled"
						disabled={isPending}
						onClick={() => {
							setMessage(null);
							startTransition(async () => {
								const result = await resetAndSyncConnectionAction(connectionId);
								if (result.ok) {
									router.refresh();
									setOpen(false);
								}
								setMessage(
									result.ok
										? { text: firstCopy ? "Started copying." : "Started copying again.", tone: "success" }
										: { text: result.message, tone: "error" },
								);
							});
						}}
						type="button"
					>
						{isPending ? "Starting…" : label}
					</Button></QuestionButtons>
				</ActionQuestion>
			) : null}
			{message ? (
				<ActionFeedback message={message.text} tone={message.tone} />
			) : null}
		</ActionRow>
	);
}

type RemoveChoice = "keep" | "erase";

/** Shown under the greyed delete button: the one thing that turns it on. */
export const removeConfirmReason = (name: string) => `Type ${name} above to turn this on.`;

function KeepRecordsConsequence({ appNames, language, name }: { appNames: Promise<readonly string[] | null>; language: string; name: string }) {
	return sourceRemovalCopy.disconnect(name, use(appNames), language);
}

/** One Remove step with a choice (keep the saved records by default); both ways use the server's own revoke and delete. */
function RemoveForm({
	appNames,
	canKeep,
	dataHome,
	neverConnected: offeredAsEmpty,
	uploaded,
	activeRunId,
	connectionId,
	displayName,
	removeName,
	serviceName = displayName,
	initialOpen,
	initialChoice,
}: {
	appNames?: Promise<readonly string[] | null>;
	canKeep: boolean;
	dataHome: DataHome;
	neverConnected: boolean;
	uploaded: boolean;
	activeRunId: string | null;
	connectionId: string;
	displayName: string;
	removeName: string;
	serviceName?: string;
	initialOpen: boolean;
	initialChoice: RemoveChoice;
}) {
	const [open, setOpen] = useState(initialOpen);
	const triggerId = useId();
	const dialogRef = useRef<HTMLDivElement>(null);
	const restoreFocus = useRef(false);
	useEffect(() => {
		if (open) {
			dialogRef.current?.focus();
		} else if (restoreFocus.current) {
			restoreFocus.current = false;
			document.getElementById(triggerId)?.focus();
		}
	}, [open, triggerId]);
	const [typed, setTyped] = useState("");
	const whyNotYetId = useId();
	const [removalError, setRemovalError] = useState<string | null>(null);
	// The server may hold something this page did not know of. After a refusal the person confirms with the name.
	const [askForName, setAskForName] = useState(false);
	const neverConnected = offeredAsEmpty && !askForName;
	async function remove(formData: FormData) {
		setRemovalError(null);
		const refusal = (await removeConnectionInPlaceAction(formData)) ?? null;
		setRemovalError(refusal);
		if (refusal && refusal !== APP_ACCESS_REMOVAL_FAILED) setAskForName(true);
	}
	const keepOffered = canKeep && !neverConnected;
	const { language } = usePersonDate();
	const keepId = useId();
	const keepDescriptionId = `${keepId}-consequence`;
	const [picked, setPicked] = useState<RemoveChoice>(keepOffered ? initialChoice : "erase");
	const choice = keepOffered ? picked : "erase";
	const erasing = choice === "erase";
	const confirmed = !erasing || neverConnected || typed === displayName;
	const label = neverConnected ? "Delete it" : keepOffered ? removeSourceLabel(removeName) : "Delete and erase the records";
	const sentence = neverConnected
		? uploaded
			? `Takes ${serviceName} off your list and deletes any file you uploaded for it. No records are saved.`
			: `Takes ${serviceName} off your list. There is nothing to erase.`
		: keepOffered
			? removeSourceConsequence(serviceName)
			: sourceRemovalCopy.delete(displayName, dataHome);
	const submitLabel = erasing ? (activeRunId ? "Stop the sync and delete" : keepOffered ? REMOVE_ERASE_SUBMIT_LABEL : label) : REMOVE_KEEP_LABEL;
	const close = () => {
		restoreFocus.current = true;
		setOpen(false);
		setRemovalError(null);
		setTyped("");
		setPicked(initialChoice);
	};
	if (!open) {
		return <ActionRow id={triggerId} label={label} sentence={sentence} open={false} destructive={!neverConnected && !keepOffered} onClick={() => setOpen(true)} />;
	}
	const fallback = sourceRemovalCopy.disconnect(serviceName, null, language);
	const choices = keepOffered ? (
		<fieldset className="rr-g-stack">
			<div className="rr-g-check">
				<input aria-describedby={keepDescriptionId} checked={!erasing} id={keepId} name="remove_choice" onChange={() => setPicked("keep")} type="radio" value="keep" />
				<span>
					<label htmlFor={keepId}>{REMOVE_KEEP_CHOICE}</label>
					<br />
					<span className="rr-g-second" id={keepDescriptionId}>
						{appNames ? <Suspense fallback={fallback}><KeepRecordsConsequence appNames={appNames} language={language} name={serviceName} /></Suspense> : fallback}
					</span>
				</span>
			</div>
			<label className="rr-g-check">
				<input checked={erasing} name="remove_choice" onChange={() => setPicked("erase")} type="radio" value="erase" />
				<span>
					{REMOVE_ERASE_LABEL}
					<br />
					<span className="rr-g-second">{sourceRemovalCopy.delete(displayName, dataHome)}</span>
				</span>
			</label>
		</fieldset>
	) : null;
	return (
		<ActionQuestion dialogRef={dialogRef} heading={keepOffered ? label : undefined} label={label} question={keepOffered ? REMOVE_RECORDS_QUESTION : undefined} sentence={sentence} onCancel={close}>
			{removalError ? <p role="alert">{removalError}</p> : null}
			{erasing ? (
				<form action={remove} className="rr-g-form" ref={preserveRemovalConfirmation}>
					<input name="connection_id" type="hidden" value={connectionId} />
					{activeRunId ? <input name="cancel_run_id" type="hidden" value={activeRunId} /> : null}
					<input name="confirm_delete" type="hidden" value={confirmed ? connectionId : ""} />
					{choices ?? <input name="remove_choice" type="hidden" value="erase" />}
					{neverConnected ? <input name="nothing_to_erase" type="hidden" value="yes" /> : <Field id="confirm-delete-input" label={`Type ${displayName} to confirm.`}>
						<IcInput
							aria-label="Type the data source name to confirm deletion"
							autoComplete="off"
							id="confirm-delete-input"
							name="typed_name"
							onChange={(event) => setTyped(event.target.value)}
							value={typed}
						/>
					</Field>}
					<QuestionButtons onCancel={close}><PendingButton aria-describedby={confirmed ? undefined : whyNotYetId} tone="danger" disabled={!confirmed} type="submit" pendingLabel="Working…">{submitLabel}</PendingButton></QuestionButtons>
					{confirmed ? null : <p className="rr-g-second" id={whyNotYetId}>{removeConfirmReason(displayName)}</p>}
				</form>
			) : (
				<form action={remove} className="rr-g-form" ref={preserveRemovalConfirmation}>
					<input name="connection_id" type="hidden" value={connectionId} />
					<input name="confirm_revoke" type="hidden" value="yes" />
					<input name="remove_choice" type="hidden" value="keep" />
					{choices}
					<QuestionButtons onCancel={close}><PendingButton tone="outlined" type="submit" pendingLabel="Working…">{submitLabel}</PendingButton></QuestionButtons>
				</form>
			)}
		</ActionQuestion>
	);
}

function ActionFeedback({
	message,
	tone,
}: {
	message: string;
	tone: "error" | "success";
}) {
	return tone === "error" ? (
		<div className="rr-g-stack" role="alert">
			<StateMark tone="attention">{ACTION_ERROR_COPY}</StateMark>
			<WentWrong message={message} />
		</div>
	) : (
		<p
			aria-live="polite"
			className="rr-g-second"
			role="status"
		>
			{message}
		</p>
	);
}
