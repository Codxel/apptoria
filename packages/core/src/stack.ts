import { z } from "zod";
import { BRAIN_PATH_PATTERN } from "./analysis.js";

/**
 * `brain/templates/<id>/stack.json`: a stack profile that `apptoria new` copies (milestone 5
 * design 9.1). The files to copy are in `brain/templates/<id>/files/`.
 */
export const StackProfileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^[a-z][a-z0-9-]*$/),
  title: z.string().min(1),
  summary: z.string().min(1),
  /** The brain entry that describes the stack. */
  profile: z.string().regex(BRAIN_PATH_PATTERN),
  /** Shown after creation: what the first task should ask for. */
  firstTask: z.string().min(1),
});
export type StackProfile = z.infer<typeof StackProfileSchema>;

/** The placeholders a template file may use, as `{{name}}`. */
export const TEMPLATE_PLACEHOLDERS = [
  "projectId",
  "projectName",
  "date",
  "language",
  "operator",
] as const;
export type TemplatePlaceholder = (typeof TEMPLATE_PLACEHOLDERS)[number];
export type TemplateValues = Readonly<Record<TemplatePlaceholder, string>>;

/** A stack profile id: lowercase letters, digits, and dashes. */
export const STACK_ID_PATTERN = /^[a-z][a-z0-9-]*$/;

/**
 * Replaces every `{{name}}` of `TEMPLATE_PLACEHOLDERS` with its value (design 9.1). An unknown
 * placeholder is an error, so a typo in a template never reaches a product. Pure.
 */
export function renderTemplate(text: string, values: TemplateValues): string {
  const known = new Set<string>(TEMPLATE_PLACEHOLDERS);
  const unknown = new Set<string>();
  const out = text.replace(/\{\{\s*([^{}]*?)\s*\}\}/g, (_match, name: string) => {
    if (!known.has(name)) {
      unknown.add(name);
      return "";
    }
    return values[name as TemplatePlaceholder];
  });
  if (unknown.size > 0) {
    throw new Error(
      `Unknown template placeholder: ${[...unknown].map((n) => `{{${n}}}`).join(", ")}; known: ${TEMPLATE_PLACEHOLDERS.join(", ")}`,
    );
  }
  return out;
}
