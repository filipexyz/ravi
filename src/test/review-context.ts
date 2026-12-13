// No runtime imports. This check must run before test modules or fixture setup.
export const RAVI_RUNTIME_CONTEXT_ENV_KEYS = [
  "RAVI_ACCOUNT_ID",
  "RAVI_ACTOR_AGENT_ID",
  "RAVI_ACTOR_TYPE",
  "RAVI_AGENT_ID",
  "RAVI_AUTOMATION_PRINCIPAL",
  "RAVI_CANONICAL_CHAT_ID",
  "RAVI_CHANNEL",
  "RAVI_CHAT_ID",
  "RAVI_CONTACT_ID",
  "RAVI_CONTEXT_KEY",
  "RAVI_GATEWAY_INTERNAL",
  "RAVI_GATEWAY_URL",
  "RAVI_GROUP_ID",
  "RAVI_GROUP_NAME",
  "RAVI_HOST_CLI_GATEWAY",
  "RAVI_INSTANCE_ID",
  "RAVI_NORMALIZED_SENDER_ID",
  "RAVI_PARENT_TASK_ID",
  "RAVI_PLATFORM_IDENTITY_ID",
  "RAVI_RAW_SENDER_ID",
  "RAVI_SENDER_ID",
  "RAVI_SENDER_NAME",
  "RAVI_SENDER_PHONE",
  "RAVI_SESSION_CALLBACK_URL",
  "RAVI_SESSION_KEY",
  "RAVI_SESSION_NAME",
  "RAVI_SESSION_TOKEN",
  "RAVI_SLACK_GATEWAY_URL",
  "RAVI_TASK_ACTOR",
  "RAVI_TASK_ID",
  "RAVI_TASK_PROFILE_ID",
  "RAVI_TASK_SESSION",
  "RAVI_TASK_WORKSPACE",
  "RAVI_THREAD_HANDOFF_ID",
  "RAVI_THREAD_ID",
  "RAVI_THREAD_SLUG",
  "RAVI_TRIGGER_ID",
  "RAVI_TURN_HELD_BELOW_AGENT",
  "RAVI_TURN_OWNER_AUTHORITY",
  "RAVI_TURN_SCOPED_AUTHORITY",
] as const;

/** Refuse inherited turn authority by name alone, even when a marker is empty. */
export function assertNoReviewContext(env: Readonly<Record<string, string | undefined>>): void {
  if (RAVI_RUNTIME_CONTEXT_ENV_KEYS.some((key) => Object.hasOwn(env, key))) {
    throw new Error("REVIEW_CONTEXT_REFUSED: use static review. An isolated service does not isolate the reviewer.");
  }
}
