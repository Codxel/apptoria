/** Task IDs look like `T-0042`. The number grows per tenant. */
export const TASK_ID_PATTERN = /^T-\d{4,}$/;

export function formatTaskId(sequence: number): string {
  if (!Number.isInteger(sequence) || sequence < 1) {
    throw new RangeError(`Task sequence must be a positive integer, got ${sequence}`);
  }
  return `T-${String(sequence).padStart(4, "0")}`;
}

export function parseTaskId(id: string): number {
  if (!TASK_ID_PATTERN.test(id)) {
    throw new Error(`Invalid task ID: ${id}`);
  }
  return Number(id.slice(2));
}

/** Branch name for a task: `factory/T-0042-short-description`. */
export function taskBranchName(id: string, title: string): string {
  parseTaskId(id);
  const slug = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug ? `factory/${id}-${slug}` : `factory/${id}`;
}
