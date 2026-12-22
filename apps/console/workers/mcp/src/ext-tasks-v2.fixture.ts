// A pinned copy of the task result shapes of MCP 2026-07-28, taken from `@modelcontextprotocol/ext-tasks` 0.2.3
// (`dist/core/v2/schemas.js`: TaskBaseShape, DetailedTaskV2Schema, CreateTaskResultV2Schema, GetTaskResultV2Schema,
// CompleteCallToolResultV2Schema, UpdateTaskResultV2Schema, CancelTaskResultV2Schema). The package is not a dependency of
// this repository; the copy keeps what the Worker answers checked against it. Imported only by `*.test.ts` files.
// `strictObject` stands for the package's `z.object` where the package strips unknown keys, so an extra key the Worker adds
// to a task fails here instead of passing unseen.

import { z } from "zod";

const meta = z.record(z.string(), z.unknown());

const TaskBaseShape = {
  taskId: z.string(),
  statusMessage: z.string().optional(),
  createdAt: z.string(),
  lastUpdatedAt: z.string(),
  ttlMs: z.int().nullable(),
  pollIntervalMs: z.int().optional(),
};

export const TaskStatusV2Schema = z.enum(["working", "input_required", "completed", "failed", "cancelled"]);

/** `CompleteCallToolResultV2Schema`: the `result` of a completed task, with `resultType: "complete"`. */
export const CompleteCallToolResultV2Schema = z.looseObject({
  resultType: z.literal("complete"),
  content: z.array(z.looseObject({ type: z.string() })),
  structuredContent: z.unknown().optional(),
  isError: z.boolean().optional(),
  _meta: meta.optional(),
});

const DetailedTaskV2Schema = z.discriminatedUnion("status", [
  z.strictObject({ ...TaskBaseShape, status: z.literal("working") }),
  z.strictObject({
    ...TaskBaseShape,
    status: z.literal("input_required"),
    inputRequests: z.record(z.string(), z.unknown()),
  }),
  z.strictObject({ ...TaskBaseShape, status: z.literal("completed"), result: CompleteCallToolResultV2Schema }),
  z.strictObject({
    ...TaskBaseShape,
    status: z.literal("failed"),
    error: z.strictObject({ code: z.int(), message: z.string(), data: z.unknown().optional() }),
  }),
  z.strictObject({ ...TaskBaseShape, status: z.literal("cancelled") }),
]);

/** `CreateTaskResultV2Schema`: the answer of a `tools/call` that became a task. */
export const CreateTaskResultV2Schema = z.strictObject({
  ...TaskBaseShape,
  status: TaskStatusV2Schema,
  resultType: z.literal("task"),
  _meta: meta.optional(),
});

/** `GetTaskResultV2Schema`: a `DetailedTask` plus `resultType: "complete"` (the package intersects the two). */
export function parseGetTaskResult(value: unknown) {
  const { resultType, _meta, ...task } = z.looseObject({ resultType: z.literal("complete"), _meta: meta.optional() }).parse(value);
  return { resultType, _meta, task: DetailedTaskV2Schema.parse(task) };
}

/** `UpdateTaskResultV2Schema` and `CancelTaskResultV2Schema`: an empty acknowledgement. */
export const AckTaskResultV2Schema = z.strictObject({ resultType: z.literal("complete"), _meta: meta.optional() });
