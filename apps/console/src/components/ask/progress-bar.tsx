// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/** A thin bar in the app's accent colour, in place of the browser's own progress control. */
export function ProgressBar({
	label,
	percent,
}: {
	label: string;
	percent: number;
}) {
	const value = Math.max(0, Math.min(100, Math.round(percent)));
	return (
		<div
			aria-label={label}
			aria-valuemax={100}
			aria-valuemin={0}
			aria-valuenow={value}
			className="h-1.5 w-full overflow-hidden rounded-full bg-border"
			role="progressbar"
		>
			<div
				className="h-full bg-primary"
				style={{ width: `${value}%` }}
			/>
		</div>
	);
}
