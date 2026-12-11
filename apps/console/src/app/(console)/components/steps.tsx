// Copyright The PDP-Connect Contributors
// SPDX-License-Identifier: Apache-2.0
import { Check } from "lucide-react";
import type { ReactNode } from "react";
export type SetupStep = { title: string; state: "done" | "current" | "later" | "waiting"; content?: ReactNode };
export function Steps({ steps }: { steps: SetupStep[] }) {
  return (
    <ol className="rr-g-steps-path">
      {steps.map((step, index) => (
        <li key={step.title} data-state={step.state} aria-current={step.state === "current" ? "step" : undefined}>
          <span className="rr-g-steps-path__number">
            {step.state === "done" ? <Check aria-label="Done" /> : index + 1}
          </span>
          <div className="rr-g-stack">
            <h2 className="rr-g-steps-path__title">{step.title}</h2>
            {step.content}
          </div>
        </li>
      ))}
    </ol>
  );
}
