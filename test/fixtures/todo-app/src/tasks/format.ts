import type { TaskItem } from "./store.ts";

export function formatTaskLine(
  item: TaskItem,
  includeTimestamp = false,
): string {
  const marker = item.completed ? "[x]" : "[ ]";
  const cleanTitle = item.title.trim();
  const parts: string[] = [marker, item.id, cleanTitle];
  if (includeTimestamp && item.completedAt !== undefined) {
    const label = `at=${String(item.completedAt)}`;
    parts.push(label);
  }
  let output = "";
  for (let i = 0; i < parts.length; i += 1) {
    if (i > 0) {
      output += " ";
    }
    output += parts[i];
  }
  return output;
}
