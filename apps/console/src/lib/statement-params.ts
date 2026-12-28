/**
 * A failed statement is reported by Drizzle as `Failed query: <sql>\nparams: <values>`; the values include whatever the
 * caller controlled (the request id is a parameter of every audit insert). Only the part before the values may be logged.
 * Pure on purpose: no Node imports, so the Edge Sentry config can load it.
 */
export function withoutStatementParams(message: string): string {
  return message.split(/\r?\nparams:/)[0] ?? "";
}
