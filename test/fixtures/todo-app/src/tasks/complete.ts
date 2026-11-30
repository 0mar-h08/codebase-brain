import { getTask, saveTask, type TaskItem } from "./store.ts";

export interface CompleteResult {
  changed: boolean;
  task: TaskItem;
}

export function completeTask(
  id: string,
  nowMs = Date.now(),
): CompleteResult {
  const existing = getTask(id);
  if (existing === undefined) {
    throw new Error(`Unknown task id: ${id}`);
  }
  if (existing.completed) {
    return { changed: false, task: existing };
  }
  const updated: TaskItem = {
    ...existing,
    completed: true,
    completedAt: nowMs,
  };
  saveTask(updated);
  return { changed: true, task: updated };
}
