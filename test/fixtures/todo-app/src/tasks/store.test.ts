import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { completeTask } from "./complete.ts";
import { formatTaskLine } from "./format.ts";
import { addTask, clearTasks, getTask } from "./store.ts";

describe("todo task store and completion", () => {
  beforeEach(() => {
    clearTasks();
  });

  it("marks an open task completed with a timestamp", () => {
    addTask("task-1", "Write release notes");

    const result = completeTask("task-1", 1000);

    assert.equal(result.changed, true);
    assert.equal(result.task.completed, true);
    assert.equal(result.task.completedAt, 1000);
    assert.equal(
      formatTaskLine(result.task, true),
      "[x] task-1 Write release notes at=1000",
    );
  });

  it("keeps a completed task timestamp unchanged when completed again", () => {
    addTask("task-2", "Ship documentation");

    const first = completeTask("task-2", 2000);
    const second = completeTask("task-2", 9000);

    assert.equal(first.changed, true);
    assert.equal(second.changed, false);
    assert.equal(second.task.completed, true);
    assert.equal(second.task.completedAt, 2000);
    assert.equal(getTask("task-2")?.completedAt, 2000);
  });
});
