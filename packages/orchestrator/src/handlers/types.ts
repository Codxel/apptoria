import type { Ctx } from "../context.js";

/** `continue`: the handler moved the task, drive on. `park`: stop the loop (waiting or done). */
export type Outcome = "continue" | "park";
export type Handler = (ctx: Ctx) => Promise<Outcome>;
