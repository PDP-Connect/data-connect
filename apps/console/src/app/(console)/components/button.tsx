// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * The one button (GRAMMAR.md 5). It wraps the shared brand primitive (`@pdpp/brand-react`
 * `buttonVariants`, the `.pdpp-btn` classes in `brand-react/src/components.css`); it adds no second
 * button system. Variants are props:
 *
 *   size  "regular" (36px, 14px/500; every button) | "large" (44px, 15px/600; the single filled
 *         button of a Task page and the action of a "needs you" row)
 *   tone  "filled" (the page's one main action) | "outlined" (everything else) | "danger" (removal)
 *         | "quiet" (a text button with no box: a toggle, a "Show all") | "link" (reads as a link)
 *
 * Width is always the label's. A link drawn as a button takes `buttonClass({ size, tone })`.
 * Use a Row instead when the action belongs to a list item; use Field's submit for a form.
 */

// The brand button module alone: the package index also loads the shell, which needs a router.
import { buttonVariants } from "@pdpp/brand-react/button";
import { type ButtonHTMLAttributes, forwardRef } from "react";

export type ButtonSize = "regular" | "large";
export type ButtonTone = "filled" | "outlined" | "danger" | "quiet" | "link";

export function buttonClass({ size = "regular", tone = "outlined", className }: { size?: ButtonSize; tone?: ButtonTone; className?: string } = {}): string {
  const extra = className ? ` ${className}` : "";
  if (tone === "link") return `rr-g-inline${extra}`;
  const base = buttonVariants({
    size: size === "large" ? "lg" : "default",
    variant: tone === "filled" ? "default" : tone === "danger" ? "destructive" : "ghost",
  });
  return `${base}${tone === "quiet" ? " rr-g-btn--quiet" : ""}${extra}`;
}

export type ButtonProps = Omit<ButtonHTMLAttributes<HTMLButtonElement>, "type"> & {
  size?: ButtonSize;
  tone?: ButtonTone;
  type?: "button" | "submit" | "reset";
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ size, tone = "filled", className, type = "button", ...props }, ref) {
  return <button {...props} className={buttonClass({ className, size, tone })} data-slot="button" data-tone={tone} ref={ref} type={type} />;
});
