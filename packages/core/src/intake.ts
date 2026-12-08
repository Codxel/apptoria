import { z } from "zod";
import { type Language, LanguageSchema } from "./analysis.js";
import { TaskKindSchema, TaskPrioritySchema, TaskSourceSchema } from "./task.js";

/**
 * A request from outside the Operator's terminal (milestone 5 design 10): a GitHub issue or a
 * Sentry event in phase 2. `source` with `externalId` is the idempotency key.
 */
export const IntakeItemSchema = z.strictObject({
  source: TaskSourceSchema,
  /** The issue or event id; with the source, the idempotency key. */
  externalId: z.string().min(1).max(200),
  projectId: z.string().min(1),
  /** Untrusted: the normalizer treats it as data, as today. */
  text: z.string().min(1).max(20_000),
  title: z.string().max(200).optional(),
  kind: TaskKindSchema.optional(),
  language: LanguageSchema.optional(),
  priority: TaskPrioritySchema.optional(),
  requestedBy: z.string().min(1),
  /** Internal: never copied into a client artifact. */
  url: z.string().url().optional(),
  receivedAt: z.iso.datetime(),
});
export type IntakeItem = z.infer<typeof IntakeItemSchema>;

export const INTAKE_UPDATE_KINDS = [
  "accepted",
  "questions",
  "plan_ready",
  "done",
  "blocked",
] as const;
export type IntakeUpdateKind = (typeof INTAKE_UPDATE_KINDS)[number];

export type IntakeUpdate = {
  kind: IntakeUpdateKind;
  taskId: string;
  /** Client-safe text built by code; passes the leak filter before it is sent. */
  message: string;
};

const ACK_TEXT: Readonly<Record<Language, Readonly<Record<IntakeUpdateKind, string>>>> = {
  en: {
    accepted: "We received this request as task {taskId} and will start on it soon.",
    questions: "Task {taskId} has questions before the work can continue.",
    plan_ready: "The plan for task {taskId} is ready for review.",
    done: "Task {taskId} is done.",
    blocked: "Task {taskId} is on hold; we will follow up.",
  },
  es: {
    accepted: "Recibimos este pedido como la tarea {taskId} y empezaremos pronto.",
    questions: "La tarea {taskId} tiene preguntas antes de poder continuar.",
    plan_ready: "El plan de la tarea {taskId} está listo para revisar.",
    done: "La tarea {taskId} está terminada.",
    blocked: "La tarea {taskId} está en pausa; daremos seguimiento.",
  },
};

/** The acknowledgement of one update, from a fixed table in the task language. Pure. */
export function intakeUpdate(
  kind: IntakeUpdateKind,
  taskId: string,
  language: Language,
): IntakeUpdate {
  return { kind, taskId, message: ACK_TEXT[language][kind].replace("{taskId}", taskId) };
}
