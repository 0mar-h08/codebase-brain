export interface TaskItem {
  id: string;
  title: string;
  completed: boolean;
  completedAt?: number;
}

const tasks = new Map<string, TaskItem>();

export function addTask(id: string, title: string): TaskItem {
  if (title.trim().length === 0) {
    throw new Error("Task title must not be empty");
  }
  const item: TaskItem = {
    id,
    title: title.trim(),
    completed: false,
  };
  tasks.set(id, item);
  return item;
}

export function getTask(id: string): TaskItem | undefined {
  return tasks.get(id);
}

export function listTasks(): TaskItem[] {
  return [...tasks.values()];
}

export function saveTask(item: TaskItem): TaskItem {
  tasks.set(item.id, item);
  return item;
}

export function clearTasks(): void {
  tasks.clear();
}
