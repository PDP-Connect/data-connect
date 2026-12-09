// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import { OpenExternalLink } from "../../app/(console)/components/open-external-link.tsx";
import type { ComponentProps } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";

/**
 * An answer's text as formatted text: bold, lists, links, code. The model's
 * words are untrusted, so this never produces HTML from the text (react-markdown
 * builds React elements, and raw HTML in the text is dropped), shows only the
 * elements below (others show their text), and links only to http and https
 * addresses, opened in a new tab with no opener.
 */
const ALLOWED_ELEMENTS = [
	"a",
	"blockquote",
	"br",
	"code",
	"del",
	"em",
	"li",
	"ol",
	"p",
	"pre",
	"strong",
	"table",
	"tbody",
	"td",
	"th",
	"thead",
	"tr",
	"ul",
];

const SAFE_LINK = /^https?:\/\//i;

type Props<T extends keyof React.JSX.IntrinsicElements> = ComponentProps<T> & {
	node?: unknown;
};

function Link({ children, href }: Props<"a">) {
	if (!(href && SAFE_LINK.test(href))) {
		return <span>{children}</span>;
	}
	return (
		<OpenExternalLink
			className="text-primary underline"
			href={href}
			rel="noopener noreferrer"
			target="_blank"
		>
			{children}
		</OpenExternalLink>
	);
}

/** An element with this page's classes; react-markdown's `node` is dropped so it never reaches the page. */
function styled<T extends keyof React.JSX.IntrinsicElements>(
	Tag: T,
	className: string,
) {
	return (props: Props<T>) => {
		const elementProps = { ...props };
		delete elementProps.node;
		const Element = Tag as React.ElementType;
		return <Element className={className} {...elementProps} />;
	};
}

const COMPONENTS = {
	a: Link,
	code: styled("code", "rounded bg-secondary px-1 font-mono text-[0.9em]"),
	ol: styled("ol", "mb-3 list-decimal pl-6"),
	p: styled("p", "mb-3 break-words rr-g-text-body"),
	pre: styled(
		"pre",
		"mb-3 overflow-x-auto rounded-md bg-secondary p-3 font-mono rr-g-text-body",
	),
	table: styled("table", "mb-3 block overflow-x-auto rr-g-text-body"),
	td: styled("td", "border border-border px-2 py-1"),
	th: styled("th", "border border-border px-2 py-1 text-left"),
	ul: styled("ul", "mb-3 list-disc pl-6"),
};

export function AnswerMarkdown({ text }: { text: string }) {
	return (
		<Markdown
			allowedElements={ALLOWED_ELEMENTS}
			components={COMPONENTS}
			remarkPlugins={[remarkGfm]}
			skipHtml
			unwrapDisallowed
			urlTransform={(url) => (SAFE_LINK.test(url) ? url : "")}
		>
			{text}
		</Markdown>
	);
}
