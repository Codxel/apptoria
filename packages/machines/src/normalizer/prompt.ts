import type { ToolGuard } from "@apptoria/core";
import { RULES_BLOCK_NO_BRAIN } from "../prompt-common.js";
import { promptVersion } from "../prompt-version.js";
import type { MachineCall } from "../run-machine.js";
import { WIRE_SCHEMAS } from "../wire-schemas.js";
import { type NormalizerOutput, NormalizerOutputSchema } from "./schema.js";

const SYSTEM = [
  "You turn a raw software request typed by an operator into a normalized task. You have no tools.",
  "",
  "Produce:",
  "- title: a short English title of at most 80 characters that names what is wanted.",
  "- kind: feature (new capability), bugfix (something that should work and does not), chore (maintenance with no behavior change), or new_project (a new application or product from scratch).",
  "- description: the request cleaned up (typos and formatting fixed) in its original language, keeping every detail, name, number, and constraint the requester gave.",
  "- language: es if the request is written in Spanish, en otherwise.",
  "",
  "Do not add requirements, assumptions, or suggestions that are not in the request. Do not drop any.",
  "",
  RULES_BLOCK_NO_BRAIN,
].join("\n");

const USER_TEMPLATE = "Normalize this request:\n\n<request>\n{text}\n</request>";

export const PROMPT_VERSION = promptVersion(`${SYSTEM}\n${USER_TEMPLATE}`);

export function normalizerCall(input: {
  text: string;
  cwd: string;
  guard: ToolGuard;
}): MachineCall<NormalizerOutput> {
  return {
    machine: "normalizer",
    step: "normalize",
    systemPrompt: { kind: "custom", text: SYSTEM },
    prompt: USER_TEMPLATE.replace("{text}", () => input.text),
    promptVersion: PROMPT_VERSION,
    cwd: input.cwd,
    tools: [],
    guard: input.guard,
    wireSchema: WIRE_SCHEMAS.normalizer,
    schema: NormalizerOutputSchema,
  };
}
