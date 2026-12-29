"use client";

// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * A file chooser that reads like the rest of the app: a "Choose a file" button and, beside it, the
 * name of each chosen file. The real file input stays in the form (so the browser still submits, validates and
 * reports the files); it is only hidden from view and keeps keyboard focus and its screen-reader
 * name. The button is its label, so pressing it, or Space or Enter on the focused input, opens the chooser.
 */

import { useState } from "react";
import { buttonClass } from "./button.tsx";

export function FilePicker({
	accept,
	buttonLabel = "Choose a file",
	describedBy,
	disabled,
	id,
	multiple,
	name,
	onChange,
	replacementLabel,
	required,
	showNames = true,
}: {
	accept?: string | undefined;
	buttonLabel?: string;
	/** The id of the visible guidance beside the picker, such as accepted files and size, read with the input's name. */
	describedBy?: string | undefined;
	disabled?: boolean;
	id: string;
	multiple?: boolean;
	name: string;
	/** Told how many files are chosen after each change. */
	onChange?: (fileCount: number) => void;
	replacementLabel?: string | undefined;
	required?: boolean;
	showNames?: boolean;
}) {
	const [names, setNames] = useState<string[]>([]);
	const tone = replacementLabel ? "filled" : "outlined";
	return (
		<div className="rr-g-stack">
			<input
				accept={accept}
				aria-describedby={describedBy}
				className="peer sr-only"
				disabled={disabled}
				id={id}
				multiple={multiple}
				name={name}
				onChange={(event) => {
					const chosen = Array.from(event.currentTarget.files ?? [], (file) => file.name);
					setNames(chosen);
					onChange?.(chosen.length);
				}}
				onClick={(event) => {
					if (replacementLabel) {
						// Reselecting the same path must fire change after a rejection. The input now holds no file, so the
						// names say so too, also if the chooser is cancelled. Only a real selection reaches onChange, which
						// is what clears the refusal.
						event.currentTarget.value = "";
						setNames([]);
					}
				}}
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
					{names.length ? names.join(", ") : "No file chosen"}
				</p>
			) : null}
		</div>
	);
}
