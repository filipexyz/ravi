import { describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { installCloudAuthTestState } from "../test/cloud-auth-state.js";
import { getCanonicalTaskDir, getTaskDocPath, readTaskDocFrontmatter, writeTaskDoc } from "./task-doc.js";
import type { TaskProfileSnapshot, TaskRecord } from "./types.js";

installCloudAuthTestState();

/**
 * Explicit profile for writeTaskDoc. Without a snapshot it resolves the default profile
 * through plugin and profile discovery, which read HOME, the working directory and its ancestors.
 */
function profileSnapshot(id: string, taskDocument?: { mode: "required" | "optional" }): TaskProfileSnapshot {
  return {
    id,
    version: "1",
    label: id,
    description: "task-doc isolation",
    sessionNameTemplate: "<task-id>-work",
    workspaceBootstrap: {
      mode: "task_dir",
      ensureTaskDir: true,
    },
    sync: {
      artifactFirst: false,
      ...(taskDocument ? { taskDocument } : {}),
    },
    rendererHints: {
      label: id,
      showTaskDoc: taskDocument !== undefined,
      showWorkspace: true,
    },
    defaultTags: [],
    inputs: [],
    completion: {},
    progress: {},
    templates: {
      create: "create",
      dispatch: "dispatch",
      resume: "resume",
      dispatchSummary: "summary",
      dispatchEventMessage: "event",
      reportDoneMessage: "{{report.text}}",
      reportBlockedMessage: "{{report.text}}",
      reportFailedMessage: "{{report.text}}",
    },
    artifacts: [],
    state: [],
    sourceKind: "system",
    source: `system:${id}`,
    manifestPath: null,
  };
}

describe("task-doc", () => {
  it("parses minimal structured frontmatter from TASK.md", () => {
    const task = { id: "task-frontmatter", taskDir: getCanonicalTaskDir("task-frontmatter") };
    const docPath = getTaskDocPath(task);
    mkdirSync(task.taskDir, { recursive: true });

    writeFileSync(
      docPath,
      `---
id: "task-frontmatter"
title: "Frontmatter parse"
parent_task_id: "task-parent"
status: "blocked"
priority: "urgent"
progress: 77
progress_note: "investigando contrato do runtime"
summary: "waiting on merge"
blocker_reason: "PR dependency"
---

# Frontmatter parse
`,
      "utf8",
    );

    expect(readTaskDocFrontmatter(task)).toEqual({
      id: "task-frontmatter",
      title: "Frontmatter parse",
      parentTaskId: "task-parent",
      status: "blocked",
      priority: "urgent",
      progress: 77,
      progressNote: "investigando contrato do runtime",
      summary: "waiting on merge",
      blockerReason: "PR dependency",
    });
  });

  it("preserves progress_note when the runtime rewrites TASK.md frontmatter", () => {
    const taskDir = getCanonicalTaskDir("task-preserve-progress-note");
    const task: TaskRecord = {
      id: "task-preserve-progress-note",
      threadId: "thread-task-preserve-progress-note",
      title: "Preserve progress note",
      instructions: "Keep the descriptive note while appending sections.",
      status: "in_progress",
      priority: "high",
      progress: 42,
      taskDir,
      profileId: "doc-enabled-test",
      profileSnapshot: profileSnapshot("doc-enabled-test", { mode: "optional" }),
      createdAt: 1,
      updatedAt: 1,
    };
    const docPath = getTaskDocPath(task);
    mkdirSync(taskDir, { recursive: true });

    writeFileSync(
      docPath,
      `---
id: "task-preserve-progress-note"
title: "Preserve progress note"
parent_task_id: null
status: "in_progress"
priority: "high"
progress: 42
progress_note: "investigando o contrato de report"
summary: null
blocker_reason: null
---

# Preserve progress note
`,
      "utf8",
    );

    writeTaskDoc(task, {
      appendSection: {
        title: "Comment",
        timestamp: 2,
        lines: ["frontmatter rewrite should keep progress_note"],
      },
    });

    expect(readTaskDocFrontmatter(task).progressNote).toBe("investigando o contrato de report");
    expect(readFileSync(docPath, "utf8")).toContain('progress_note: "investigando o contrato de report"');
  });

  it("rejects TASK.md materialization for profiles without a task document policy", () => {
    const taskDir = getCanonicalTaskDir("task-runtime-only");
    const task: TaskRecord = {
      id: "task-runtime-only",
      threadId: "thread-task-runtime-only",
      title: "Runtime only",
      instructions: "No TASK.md here",
      status: "open",
      priority: "normal",
      progress: 0,
      taskDir,
      profileId: "runtime-only-test",
      profileSnapshot: profileSnapshot("runtime-only-test"),
      createdAt: 1,
      updatedAt: 1,
    };

    expect(() => writeTaskDoc(task)).toThrow(
      "Task task-runtime-only profile runtime-only-test forbids TASK.md materialization.",
    );
    expect(existsSync(join(taskDir, "TASK.md"))).toBe(false);
  });
});
