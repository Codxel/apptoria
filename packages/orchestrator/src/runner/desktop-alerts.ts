import {
  type Clock,
  type CostLedger,
  type DesktopNotifier,
  type Language,
  shownTitle,
  type TaskRecord,
} from "@apptoria/core";

/** What a desktop notification is about (milestone 8 item 28). */
export type DesktopAlertKind =
  | "answers"
  | "plan"
  | "preview"
  | "merge"
  | "blocked"
  | "done"
  | "daily_spend";

/** The share of the daily cap at which the runner warns once per day. */
export const DAILY_SPEND_ALERT_SHARE = 0.8;

const STATE_ALERTS: Partial<
  Record<TaskRecord["state"], Exclude<DesktopAlertKind, "daily_spend" | "preview">>
> = {
  awaiting_answers: "answers",
  plan_review: "plan",
  human_review: "merge",
  blocked: "blocked",
  done: "done",
};

const TITLES: Record<Language, Record<Exclude<DesktopAlertKind, "daily_spend">, string>> = {
  en: {
    answers: "{id} has questions for you",
    plan: "{id}: a plan to approve",
    preview: "{id}: a preview to try",
    merge: "{id}: ready for your merge approval",
    blocked: "{id} is blocked",
    done: "{id} is done",
  },
  es: {
    answers: "{id} tiene preguntas para ti",
    plan: "{id}: un plan para aprobar",
    preview: "{id}: una vista previa para probar",
    merge: "{id}: listo para tu aprobación de merge",
    blocked: "{id} está bloqueada",
    done: "{id} está terminada",
  },
};

const RUN = { en: "Run", es: "Ejecuta" } as const;

export type DesktopAlertText = { title: string; body: string };

/**
 * The text of one task notification: short, in the task language, with the display title and
 * the next command. `hint` is the first next-step line for a block (it names the exact command).
 */
export function taskAlertText(
  kind: Exclude<DesktopAlertKind, "daily_spend">,
  record: TaskRecord,
  input: { prefix: string; previewId?: string; hint?: string },
): DesktopAlertText {
  const { task } = record;
  const language: Language = task.language === "es" ? "es" : "en";
  const id = task.id;
  const command = {
    answers: `${input.prefix} answer ${id}`,
    plan: `${input.prefix} plan ${id} --show`,
    preview: `${input.prefix} preview ${id} --open ${input.previewId ?? ""}`.trim(),
    merge: `${input.prefix} review ${id}`,
    blocked: `${input.prefix} status ${id}`,
    done: `${input.prefix} status ${id}`,
  }[kind];
  const next =
    kind === "blocked" && input.hint !== undefined
      ? input.hint.replace(/^(Run|Or):\s*/, `${RUN[language]}: `)
      : `${RUN[language]}: ${command}`;
  return {
    title: TITLES[language][kind].replace("{id}", id),
    body: `${shownTitle(task)}. ${next}`,
  };
}

/** The once-a-day warning at 80 percent of the daily cap. Factory text, in English. */
export function dailySpendAlertText(
  spentUsd: number,
  capUsd: number,
  prefix: string,
): DesktopAlertText {
  return {
    title: `Today's spend passed ${Math.round(DAILY_SPEND_ALERT_SHARE * 100)}% of the daily cap`,
    body: `$${spentUsd.toFixed(2)} of $${capUsd.toFixed(2)}. New tasks wait at the cap. Run: ${prefix} cost`,
  };
}

/**
 * Desktop notifications from the runner (milestone 8 item 28): a task that settles where the
 * Operator acts (answers, plan approval, merge approval), a blocked or done task, a preview
 * ready to try, and the day's spend passing 80 percent of the daily cap, once per local day.
 * Never throws: a failure is logged.
 */
export class DesktopAlerts {
  private lastSpendAlertDay: string | undefined;

  constructor(
    private readonly d: {
      tenantId: string;
      notifier: DesktopNotifier;
      clock: Pick<Clock, "now" | "startOfLocalDay">;
      prefix: string;
      ledger?: Pick<CostLedger, "total">;
      dailyCapUsd?: number;
      hints?: (record: TaskRecord) => string[];
      log?: (line: string) => void;
    },
  ) {}

  private async show(text: DesktopAlertText): Promise<void> {
    try {
      await this.d.notifier.show(text);
    } catch (error) {
      this.d.log?.(`Desktop notification failed: ${(error as Error).message}`);
    }
  }

  /** A task settled after a run: notifies when it waits for the Operator, is blocked, or is done. */
  async settled(record: TaskRecord): Promise<void> {
    const kind = STATE_ALERTS[record.state];
    if (kind === undefined) return;
    const hint = kind === "blocked" ? this.d.hints?.(record)[0] : undefined;
    await this.show(
      taskAlertText(kind, record, {
        prefix: this.d.prefix,
        ...(hint !== undefined ? { hint } : {}),
      }),
    );
  }

  /** A preview is running and waits for the Operator to try it. */
  async previewReady(record: TaskRecord, previewId: string): Promise<void> {
    await this.show(taskAlertText("preview", record, { prefix: this.d.prefix, previewId }));
  }

  /** Called every runner tick: warns once per local day when the spend passes 80 percent. */
  async tick(): Promise<void> {
    const cap = this.d.dailyCapUsd;
    if (cap === undefined || !this.d.ledger) return;
    const now = this.d.clock.now();
    const start = this.d.clock.startOfLocalDay(now);
    const day = start.toISOString();
    if (this.lastSpendAlertDay === day) return;
    let spent: number;
    try {
      spent = await this.d.ledger.total({ tenantId: this.d.tenantId, since: day });
    } catch {
      return;
    }
    if (spent < cap * DAILY_SPEND_ALERT_SHARE) return;
    this.lastSpendAlertDay = day;
    await this.show(dailySpendAlertText(spent, cap, this.d.prefix));
  }
}
