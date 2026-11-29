"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { PendingButton } from "../../components/pending-button.tsx";
import { IcInput } from "@pdpp/brand-react";
import { useRouter } from "next/navigation";
import { useId, useState, useTransition, type ReactNode } from "react";
import { WentWrong } from "../add/connect-parts.tsx";
import { keptSecretWord } from "../../lib/saved-secret-words.ts";
import {
	deleteConnectionAction,
	resetAndSyncConnectionAction,
	revokeConnectionAction,
} from "./actions.ts";
import { ACTION_ERROR_COPY } from "./source-detail-copy.ts";
import { Field } from "../../components/field.tsx";
import { Row, RowGroup } from "../../components/row.tsx";
import { StateMark } from "../../components/state-mark.tsx";
import { Button } from "../../components/button.tsx";

interface Props {
	/** Which part to draw: the reset row (in Manage), the Remove group, or both (default). */
	section?: "manage" | "remove" | "both";
	activeRunId?: string | null;
	connectionId: string | null;
	displayName: string;
  serviceName?: string;
  /** What the source saved ("username_password", a key…): the noun in "Your records and <noun> are kept". */
  credentialKind?: string | null;
	error?: string;
	message?: string;
	setupFailed?: boolean;
  inactive?: boolean;
  neverConnected?: boolean;
  /** The connector is not installed: nothing that has to run it can start. */
  connectorNotInstalled?: boolean;
  /** False when nothing has been copied: copying everything again would change nothing. */
  hasRecords?: boolean;
	initialDialog?: "reset" | "disconnect" | "delete";
}

export const sourceRemovalCopy = {
	reset: (name: string, credentialKind?: string | null) =>
		`Starts over and copies all of ${name} again. Your records and ${keptSecretWord(credentialKind)} are kept while it runs.`,
	disconnect: (name: string) =>
		`Stops checking and signs DataConnect out of ${name}. Your records stay, and apps that can read them still can.`,
	delete: (name: string) =>
		`Erases every record from ${name} on this computer. This cannot be undone. Apps keep any copies they already took.`,
};

export function ConnectionDangerZone({
	section = "both",
	activeRunId = null,
	connectionId,
	displayName,
  serviceName = displayName,
  credentialKind,
	error,
	message,
	setupFailed = false,
  inactive = false,
  neverConnected = false,
  connectorNotInstalled = false,
  hasRecords = true,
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
	const reset = setupFailed || inactive || !hasRecords ? null : connectorNotInstalled ? (
		<p className="rr-g-second">Copying everything again needs {serviceName} to be installed again first.</p>
	) : (
		<ResetSourceForm
			connectionId={connectionId}
			displayName={displayName}
			serviceName={serviceName}
			credentialKind={credentialKind}
			initialOpen={initialDialog === "reset"}
		/>
	);
	const remove = (
		<RowGroup id="danger-zone" label="Remove">
			{error ? <ActionFeedback message={error} tone="error" /> : null}
			{message ? <ActionFeedback message={message} tone="success" /> : null}
			{setupFailed || inactive ? null : (
				<RevokeForm
					connectionId={connectionId}
					displayName={displayName}
					serviceName={serviceName}
					initialOpen={initialDialog === "disconnect"}
				/>
			)}
			<DeleteForm
				neverConnected={neverConnected}
				activeRunId={activeRunId}
				connectionId={connectionId}
				displayName={displayName}
				serviceName={serviceName}
				initialOpen={initialDialog === "delete"}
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
	label,
	sentence,
	onClick,
	children,
  open,
  destructive = false,
}: {
  open: boolean;
  destructive?: boolean;
	label: string;
	sentence: string;
	onClick: () => void;
	children?: ReactNode;
}) {
	return (
		<Row expanded={open} label="action" name={label} onClick={onClick} second={open ? undefined : sentence} tone={destructive ? "danger" : undefined}>
			{children}
		</Row>
	);
}

function ActionQuestion({
	label,
	sentence,
	onCancel,
	children,
}: {
	label: string;
	sentence: string;
	onCancel: () => void;
	children: ReactNode;
}) {
	const id = useId();
	return (
		<div
			aria-describedby={`${id}-sentence`}
			aria-labelledby={`${id}-title`}
			className="rr-g-stack"
			onKeyDown={(event) => {
				if (event.key === "Escape") onCancel();
			}}
			role="alertdialog"
			tabIndex={-1}
		>
			<p className="rr-g-value" id={`${id}-title`}>
				{label}?
			</p>
			<p className="rr-g-second" id={`${id}-sentence`}>
				{sentence}
			</p>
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
	initialOpen,
}: {
	connectionId: string;
	displayName: string;
  serviceName?: string;
  credentialKind?: string | null;
	initialOpen: boolean;
}) {
	const router = useRouter();
	const [open, setOpen] = useState(initialOpen);
	const [message, setMessage] = useState<{
		text: string;
		tone: "error" | "success";
	} | null>(null);
	const [isPending, startTransition] = useTransition();
	const label = "Copy everything again";
	const sentence = sourceRemovalCopy.reset(serviceName, credentialKind);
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
										? { text: "Started copying again.", tone: "success" }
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

function RevokeForm({
	connectionId,
	displayName,
  serviceName = displayName,
	initialOpen,
}: {
	connectionId: string;
	displayName: string;
  serviceName?: string;
	initialOpen: boolean;
}) {
	const [open, setOpen] = useState(initialOpen);
	const label = "Disconnect and keep the records";
	const sentence = sourceRemovalCopy.disconnect(serviceName);
	return (
		<ActionRow label={label} sentence={sentence} open={open} onClick={() => setOpen(true)}>
			{open ? (
				<ActionQuestion
					label={label}
					sentence={sentence}
					onCancel={() => setOpen(false)}
				>
					<form action={revokeConnectionAction}>
						<input name="connection_id" type="hidden" value={connectionId} />
						<input name="confirm_revoke" type="hidden" value="yes" />
						<QuestionButtons onCancel={() => setOpen(false)}><PendingButton tone="outlined" type="submit" pendingLabel="Working…">
							{label}
						</PendingButton></QuestionButtons>
					</form>
				</ActionQuestion>
			) : null}
		</ActionRow>
	);
}

function DeleteForm({
  neverConnected,
	activeRunId,
	connectionId,
	displayName,
  serviceName = displayName,
	initialOpen,
}: {
	neverConnected: boolean;
  activeRunId: string | null;
	connectionId: string;
	displayName: string;
  serviceName?: string;
	initialOpen: boolean;
}) {
	const [open, setOpen] = useState(initialOpen);
	const [typed, setTyped] = useState("");
	const confirmed = neverConnected || typed === displayName;
	const label = neverConnected ? "Delete it" : "Delete and erase the records";
	const sentence = neverConnected ? `Takes ${serviceName} off your list. There is nothing to erase.` : sourceRemovalCopy.delete(serviceName);
	const close = () => {
		setOpen(false);
		setTyped("");
	};
	return (
		<ActionRow label={label} sentence={sentence} open={open} destructive={!neverConnected} onClick={() => setOpen(true)}>
			{open ? (
				<ActionQuestion label={label} sentence={sentence} onCancel={close}>
					<form action={deleteConnectionAction} className="rr-g-form">
						<input name="connection_id" type="hidden" value={connectionId} />
						{activeRunId ? (
							<input name="cancel_run_id" type="hidden" value={activeRunId} />
						) : null}
						<input
							name="confirm_delete"
							type="hidden"
							value={confirmed ? connectionId : ""}
						/>
						{!neverConnected ? <Field id="confirm-delete-input" label={`Type ${displayName} to confirm.`}>
							<IcInput
								aria-label="Type the data source name to confirm deletion"
								autoComplete="off"
								id="confirm-delete-input"
								onChange={(event) => setTyped(event.target.value)}
								value={typed}
							/>
						</Field> : null}
						<QuestionButtons onCancel={close}><PendingButton tone="danger"
							disabled={!confirmed}
							type="submit"
						 pendingLabel="Working…">
							{activeRunId ? "Stop the sync and delete" : label}
						</PendingButton></QuestionButtons>
					</form>
				</ActionQuestion>
			) : null}
		</ActionRow>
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
