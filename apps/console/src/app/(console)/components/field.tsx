// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0

/**
 * One form field (GRAMMAR, round 2): the label (13px/500) above, the control (40px), one help line
 * (13px) under it. Fields stack in a `.rr-g-form`; the form's submit sits directly under the last
 * field at the regular button size, so the group reads as one unit:
 *
 *   form.rr-g-form
 *     Field (id "token-name", label "Name") around the input with id "token-name"
 *     div.rr-g-form__submit around the submit button
 *
 * `id` ties the label to the control; the control carries the same id. It draws the shared brand
 * field's elements (`.pdpp-field`, its label and hint, as `@pdpp/brand-react` `IcField` does) and
 * grammar.css sizes them and draws the control inside: a plain input, select or textarea, or the
 * brand `IcInput`, looks the same here.
 */

import type { ReactNode } from "react";

/** The id of a field's help line, so its control can name it in `aria-describedby`. */
export function fieldHelpId(id: string): string {
  return `${id}-help`;
}

export function Field({ id, label, help, children }: { id?: string | undefined; label: ReactNode; help?: ReactNode; children: ReactNode }) {
  return (
    <div className="pdpp-field rr-g-field">
      {id ? <label className="pdpp-field__label" htmlFor={id}>{label}</label> : <span className="pdpp-field__label">{label}</span>}
      {children}
      {help ? <span className="pdpp-field__hint" id={id ? fieldHelpId(id) : undefined}>{help}</span> : null}
    </div>
  );
}
