import type { IntakeChannel, IntakeItem, IntakeUpdate, TaskSource } from "@apptoria/core";

/**
 * An `IntakeChannel` in memory (milestone 5 design 10): items are pushed by the test, the cursor
 * is the index of the next item, and acknowledgements are recorded. Proves the port without a
 * provider.
 */
export class MemoryIntakeChannel implements IntakeChannel {
  readonly items: IntakeItem[] = [];
  readonly acks: {
    item: Pick<IntakeItem, "source" | "externalId" | "projectId">;
    update: IntakeUpdate;
  }[] = [];
  readonly polls: { cursor?: string; limit: number }[] = [];

  constructor(readonly source: TaskSource) {}

  push(...items: IntakeItem[]): void {
    this.items.push(...items);
  }

  async poll(input: { tenantId: string; cursor?: string; limit: number }) {
    this.polls.push({
      ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
      limit: input.limit,
    });
    const from = input.cursor === undefined ? 0 : Number(input.cursor);
    const items = this.items.slice(from, from + input.limit);
    return { items, cursor: String(from + items.length) };
  }

  async acknowledge(
    item: Pick<IntakeItem, "source" | "externalId" | "projectId">,
    update: IntakeUpdate,
  ): Promise<void> {
    this.acks.push({ item, update });
  }
}
