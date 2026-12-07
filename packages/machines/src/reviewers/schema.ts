import type { Machine, ReviewerKind } from "@apptoria/core";

export { type ReviewerOutput, ReviewerOutputSchema } from "@apptoria/core";

/** The machine that runs each reviewer kind. */
export const REVIEWER_MACHINES: Readonly<Record<ReviewerKind, Machine>> = {
  security: "securityReviewer",
  ux: "uxReviewer",
  ui: "uiReviewer",
  code: "codeReviewer",
};
