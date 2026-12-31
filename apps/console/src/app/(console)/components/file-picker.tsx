"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A file chooser that reads like the rest of the app: a "Choose a file" button and, beside it, the
 * name of each chosen file. The real file input stays in the form (so the browser still submits, validates and
 * reports the files for named inputs); it is only hidden from view and keeps keyboard focus and its screen-reader
 * name. The button is its label, so pressing it, or Space or Enter on the focused input, opens the chooser.
 */

import { useEffect, useRef, useState } from "react";
import { buttonClass, type ButtonTone } from "./button.tsx";

export function FilePicker({
	accept,
	buttonLabel = "Choose a file",
	buttonTone,
	clearOnOpen,
	describedBy,
	disabled,
	directory,
	id,
	multiple,
	name,
	onCancel,
	onChange,
	onFilesChange,
	onOpen,
	replacementLabel,
	required,
	showNames = true,
	summarize,
}: {
	accept?: string | undefined;
	buttonLabel?: string;
	buttonTone?: ButtonTone | undefined;
	/** The id of the visible guidance beside the picker, such as accepted files and size, read with the input's name. */
	describedBy?: string | undefined;
	clearOnOpen?: boolean;
	disabled?: boolean;
	directory?: boolean;
	id: string;
	multiple?: boolean;
	name?: string | undefined;
	onCancel?: (() => void) | undefined;
	/** Told how many files are chosen after each change. */
	onChange?: (fileCount: number) => void;
	onFilesChange?: (files: readonly File[]) => void;
	onOpen?: (() => void) | undefined;
	replacementLabel?: string | undefined;
	required?: boolean;
	showNames?: boolean;
	summarize?: (files: readonly File[]) => string;
}) {
	const [files, setFiles] = useState<File[]>([]);
	const input = useRef<HTMLInputElement>(null);
	useEffect(() => {
		const element = input.current;
		if (!element || !onCancel) return;
		element.addEventListener("cancel", onCancel);
		return () => element.removeEventListener("cancel", onCancel);
	}, [onCancel]);
	const tone = buttonTone ?? (replacementLabel ? "filled" : "outlined");
	return (
		<div className="rr-g-stack relative">
			<input
				{...(directory ? { webkitdirectory: "" } : {})}
				accept={accept}
				aria-describedby={describedBy}
				className="peer sr-only"
				disabled={disabled}
				id={id}
				multiple={directory || multiple}
				name={name}
				onChange={(event) => {
					const chosen = Array.from(event.currentTarget.files ?? []);
					setFiles(chosen);
					onChange?.(chosen.length);
					onFilesChange?.(chosen);
				}}
				onClick={(event) => {
					if (replacementLabel || clearOnOpen) {
						// Reselecting the same path must fire change after a rejection. The input now holds no file, so the
						// names say so too, also if the chooser is cancelled. Only a real selection reaches onChange, which
						// is what clears the refusal.
						event.currentTarget.value = "";
						setFiles([]);
					}
					onOpen?.();
				}}
				ref={input}
				required={required}
				type="file"
			/>
			<label
				className={`${buttonClass({ tone })} cursor-pointer peer-focus-visible:outline peer-focus-visible:outline-2`}
				data-tone={tone}
				htmlFor={id}
			>
				{replacementLabel ?? buttonLabel}
			</label>
			{showNames ? (
				<p
					aria-live="polite"
					className="rr-g-second break-words"
					data-testid="file-picker-names"
				>
					{files.length ? (summarize?.(files) ?? files.map((file) => file.name).join(", ")) : "No file chosen"}
				</p>
			) : null}
		</div>
	);
}
