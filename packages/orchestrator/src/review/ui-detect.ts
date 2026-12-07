import type { ProjectVerifyConfig } from "@apptoria/core";

/** File extensions that make a change a UI change. Stack-neutral (decision 0014). */
export const UI_EXTENSIONS: readonly string[] = [
  ".html",
  ".htm",
  ".css",
  ".scss",
  ".sass",
  ".less",
  ".jsx",
  ".tsx",
  ".vue",
  ".svelte",
  ".astro",
  ".erb",
  ".ejs",
  ".hbs",
  ".twig",
  ".blade.php",
  ".razor",
  ".cshtml",
  ".xaml",
  ".dart",
  ".swift",
  ".kt",
];

export function isUiPath(path: string): boolean {
  const lower = path.toLowerCase();
  return UI_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

const MAX_NAMED = 3;

/**
 * Whether this change has a UI the ui and ux reviewers should look at (design 8.4 step 3):
 * `ui.enabled` decides when set, a `ui.start` means yes, otherwise a changed UI file or a
 * criterion checked by screenshot.
 */
export function detectUi(input: {
  ui?: ProjectVerifyConfig["ui"];
  changedPaths: readonly string[];
  criteria: readonly { checkedBy: string }[];
}): { hasUi: boolean; reason: string } {
  const ui = input.ui;
  if (ui?.enabled === false)
    return { hasUi: false, reason: "ui.enabled is false in brain/factory.json" };
  if (ui?.enabled === true)
    return { hasUi: true, reason: "ui.enabled is true in brain/factory.json" };
  if (ui?.start !== undefined)
    return { hasUi: true, reason: "ui.start is set in brain/factory.json" };
  const uiFiles = input.changedPaths.filter(isUiPath);
  if (uiFiles.length > 0) {
    const named = uiFiles.slice(0, MAX_NAMED).join(", ");
    const more = uiFiles.length > MAX_NAMED ? ` and ${uiFiles.length - MAX_NAMED} more` : "";
    return { hasUi: true, reason: `UI files changed: ${named}${more}` };
  }
  if (input.criteria.some((c) => c.checkedBy === "screenshot")) {
    return { hasUi: true, reason: "an acceptance criterion is checked by screenshot" };
  }
  return { hasUi: false, reason: "no UI in this change" };
}
