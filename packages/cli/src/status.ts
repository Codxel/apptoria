import { TASK_STATES, type TaskRecord, type TaskState } from "@apptoria/core";

/** Renders the task board shown by `factory status`. Pure, so it is easy to test. */
export function renderStatus(records: TaskRecord[]): string {
  if (records.length === 0) {
    return 'No tasks yet. Create one with: factory task "<description>" --repo <path>';
  }
  const byState = new Map<TaskState, TaskRecord[]>();
  for (const record of records) {
    const list = byState.get(record.state) ?? [];
    list.push(record);
    byState.set(record.state, list);
  }
  const lines: string[] = [];
  for (const state of TASK_STATES) {
    const list = byState.get(state);
    if (!list) continue;
    lines.push(`${state} (${list.length})`);
    for (const { task, note } of list) {
      const suffix = note ? `  [${note}]` : "";
      lines.push(`  ${task.id}  ${task.projectId}  ${task.title}${suffix}`);
    }
  }
  return lines.join("\n");
}
