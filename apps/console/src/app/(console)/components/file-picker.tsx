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
	disabled,
	id,
	multiple,
	name,
	required,
}: {
	accept?: string | undefined;
	buttonLabel?: string;
	disabled?: boolean;
	id: string;
	multiple?: boolean;
	name: string;
	required?: boolean;
}) {
	const [names, setNames] = useState<string[]>([]);
	return (
		<div className="rr-g-stack">
			<input
				accept={accept}
				className="peer sr-only"
				disabled={disabled}
				id={id}
				multiple={multiple}
				name={name}
				onChange={(event) =>
					setNames(
						Array.from(event.currentTarget.files ?? [], (file) => file.name),
					)
				}
				required={required}
				type="file"
			/>
			<label
				className={`${buttonClass({ tone: "outlined" })} cursor-pointer peer-focus-visible:outline peer-focus-visible:outline-2`}
				htmlFor={id}
			>
				{buttonLabel}
			</label>
			<p
				aria-live="polite"
				className="rr-g-second break-words"
				data-testid="file-picker-names"
			>
				{names.length ? names.join(", ") : "No file chosen"}
			</p>
		</div>
	);
}
