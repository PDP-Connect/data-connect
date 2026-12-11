// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import Link from "next/link";
import { buttonClass } from "../../components/button.tsx";
import { OpenExternalLink } from "../../components/open-external-link.tsx";
import type { SetupLink } from "./connect-copy.ts";

export function SourceSetupLink({
	link,
	tone,
}: {
	link: SetupLink;
	tone: "filled" | "outlined" | "plain";
}) {
	const className =
		tone === "plain"
			? `${buttonClass({ tone: "link" })} inline-flex min-h-11 items-center underline underline-offset-4`
			: buttonClass({ tone });
	return link.href.startsWith("https://") ? (
		<OpenExternalLink
			className={className}
			href={link.href}
			rel="noopener noreferrer"
			target="_blank"
		>
			{link.label}
		</OpenExternalLink>
	) : (
		<Link className={className} href={link.href} prefetch={false}>
			{link.label}
		</Link>
	);
}
