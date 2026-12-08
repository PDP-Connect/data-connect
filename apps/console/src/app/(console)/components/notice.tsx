// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

import type { ReactNode } from "react";

const fixtures = {
  warning: { Element: "section", className: "mb-8 rounded-md border border-[color:var(--warning)]/35 bg-[color:var(--warning-wash)]/45 px-4 py-3 shadow-[inset_3px_0_0_0_var(--warning)]", role: "status" },
  danger: { Element: "section", className: "mb-8 rounded-md border border-destructive/30 bg-destructive/5 px-4 py-3 shadow-[inset_3px_0_0_0_color-mix(in_oklab,var(--destructive)_60%,transparent)]", role: "alert" },
  neutral: { Element: "div", className: "rounded-r-md border border-l-4 border-l-border px-4 py-3", role: "status" },
} as const;

export type NoticeTone = keyof typeof fixtures;

interface NoticeProps {
  readonly tone: NoticeTone;
  /** The caller supplies the heading markup appropriate to its page. */
  readonly title?: ReactNode;
  readonly children: ReactNode;
  readonly action?: ReactNode;
  readonly className?: string;
}

/** A left-edged notice; keep the reading order title, content, then action. */
export function Notice({ tone, title, children, action, className }: NoticeProps) {
  const { Element, className: baseClassName, role } = fixtures[tone];
  return (
    <Element className={className ? `${baseClassName} ${className}` : baseClassName} role={role}>
      {title}
      {children}
      {action}
    </Element>
  );
}
