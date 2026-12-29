/**
 * The open-loops queue, as a WHERE clause.
 *
 * Live counts against prod D1 (2026-09-21): 523 entries carry "task" without
 * "status:deprecated" — deprecation is not a completion signal, only 13 rows
 * were ever deprecated. Excluding agent-log tags (claude-response,
 * codex-response, devin-response, build-log, resume-playbook) leaves 192 real candidates, a
 * mix of user commitments and agent build notes without a done signal.
 *
 * One definition, shared by GET /loops's queue, its count, and the count
 * folded into GET /brief's attention aggregate — the same reason
 * STALE_REVIEW_SQL is shared (src/memory/stale.ts): a chip that promises a
 * number the queue then fails to produce is the defect that predicate exists
 * to prevent, and one predicate is what stops it recurring here.
 */
/**
 * `now` is interpolated as a literal, not bound (T-0089.2.1): it is always
 * this process's own Date.now(), never external input, the same choice
 * dueSql (src/when/input.ts) makes — the sibling predicate this one is
 * deliberately NOT shared with (see the module comment above).
 */
export const openLoopSql = (now: number) => `tags LIKE '%"task"%'
         AND tags NOT LIKE '%"status:deprecated"%'
         AND tags NOT LIKE '%"task:done"%'
         AND tags NOT LIKE '%"claude-response"%'
         AND tags NOT LIKE '%"codex-response"%'
         AND tags NOT LIKE '%"devin-response"%'
         AND tags NOT LIKE '%"build-log"%'
         AND tags NOT LIKE '%"resume-playbook"%'
         AND (valid_until IS NULL OR valid_until > ${now})`;

export const TASK_DONE_TAG = "task:done";

/** "done" resolution: mark closed without removing the "task" tag. */
export function withTaskDone(tags: string[]): string[] {
  if (tags.includes(TASK_DONE_TAG)) return tags;
  return [...tags, TASK_DONE_TAG];
}

/** "not-task" resolution: this was never a commitment, drop the tag outright. */
export function withoutTask(tags: string[]): string[] {
  return tags.filter(t => t !== "task");
}

/** The Kanban board's columns (public/js/kanban.js), stored as one `task:<stage>` tag. */
export const TASK_STAGES = ["open", "in-progress", "in-review", "blocked", "done"] as const;
export type TaskStage = (typeof TASK_STAGES)[number];

const normalizeTag = (tag: string) => tag.trim().toLowerCase();
const STAGE_TAGS = new Set<string>(TASK_STAGES.map(stage => `task:${stage}`));

export const isTask = (tags: string[]): boolean => tags.some(t => normalizeTag(t) === "task");

/**
 * Swap the workflow tag and leave every other tag exactly as stored. "open" is written out
 * rather than implied: a row may also carry a `status:in-progress` the board reads as a
 * fallback, and only an explicit `task:` tag outranks it.
 */
export function withTaskStage(tags: string[], stage: TaskStage): string[] {
  return [...tags.filter(t => !STAGE_TAGS.has(normalizeTag(t))), `task:${stage}`];
}
