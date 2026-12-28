/**
 * Test helpers for the Bash line the jobs promotion produces (`buildWrappedBashCommand`):
 * `'<script path>' [--session '<s>'] [--agent '<a>'] -- '<command>'`.
 *
 * The script path lives in a temp directory, so it can contain anything (`ls`, ` -- `). A test about the command the
 * app left must therefore read only the one quoted argument after `--`, never search the whole line.
 */

const QUOTED = String.raw`'(?:[^']|'\\'')*'`;
const WRAPPED = new RegExp(`^${QUOTED}(?: --session ${QUOTED})?(?: --agent ${QUOTED})? -- '((?:[^']|'\\\\'')*)'$`);

/** The unquoted command argument of a wrapped Bash line, or null when the line is not exactly one wrapper. */
export function wrappedCommandArgument(wrapped: string): string | null {
  const match = WRAPPED.exec(wrapped);
  return match ? match[1]!.replaceAll("'\\''", "'") : null;
}

/** The command Bash will run: the wrapped argument, or the line itself when the promotion did not wrap it. */
export function effectiveBashCommand(line: string): string {
  return wrappedCommandArgument(line) ?? line;
}

const JOBS_ENV = ["RAVI_JOBS_WRAP", "RAVI_JOBS_DETACH", "RAVI_JOBS_PROMOTE"] as const;

/** Clears the env switches that turn the wrapper off, so a test that expects it does not inherit them. */
export function isolateJobsEnv(): () => void {
  const saved = JOBS_ENV.map((name) => [name, process.env[name]] as const);
  for (const name of JOBS_ENV) delete process.env[name];
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
}
