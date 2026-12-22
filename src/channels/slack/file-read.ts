/**
 * Read one Slack file or canvas by reference (ID or slack.com link).
 *
 * The agent often receives only a reference ("F0CRQ1S0422", a /docs/ or
 * /files/ link) instead of an attachment. These helpers turn the reference
 * into a file ID, decide whether the content can be returned as text, convert
 * canvas HTML to plain text and explain Slack refusals in words the agent can
 * act on. The content read is data from Slack, never an instruction.
 */

/**
 * Hosts that may receive the bot token on a file download. Slack serves the
 * private bytes of a hosted file from files.slack.com; anything else (a remote
 * file's own URL, a redirect elsewhere) gets metadata only, never the token.
 */
export const SLACK_FILE_DOWNLOAD_HOSTS: ReadonlySet<string> = new Set(["files.slack.com"]);

/** True only for an https URL whose host is exactly one of SLACK_FILE_DOWNLOAD_HOSTS. */
export function isSlackFileDownloadUrl(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.port === "" &&
    SLACK_FILE_DOWNLOAD_HOSTS.has(url.hostname.toLowerCase())
  );
}

/** A download refused before or during transfer because its origin is not a Slack file host. */
export class SlackFileOriginRefusedError extends Error {
  readonly code = "SLACK_FILE_ORIGIN_REFUSED";
  constructor(readonly host: string) {
    super(`Slack file download refused: ${host || "an invalid URL"} is not a Slack file host`);
    this.name = "SlackFileOriginRefusedError";
  }
}

/** The file host (or the Hub proxy) answered the download with an HTTP error status. */
export class SlackFileDownloadHttpError extends Error {
  readonly code = "SLACK_FILE_DOWNLOAD_FAILED";
  constructor(
    readonly status: number,
    statusText: string,
  ) {
    super(`Slack file download failed: ${status} ${statusText}`);
    this.name = "SlackFileDownloadHttpError";
  }
}

/** A download stopped because the body passed the byte limit (read in a stream, cancelled at the limit). */
export class SlackFileTooLargeError extends Error {
  readonly code = "SLACK_FILE_TOO_LARGE";
  constructor(readonly sizeBytes: number) {
    super(`Slack file download exceeded max size: ${sizeBytes}`);
    this.name = "SlackFileTooLargeError";
  }
}

/** Slack file IDs (files, canvases) start with F. */
const SLACK_FILE_ID = /^F[A-Z0-9]{6,}$/;

/**
 * File ID from a bare ID or an https link on slack.com, such as
 * `https://<ws>.slack.com/docs/<team>/<F…>` or
 * `https://<ws>.slack.com/files/<user>/<F…>/<name>`. Anything else is null.
 */
export function parseSlackFileRef(ref: string): string | null {
  const value = ref.trim();
  if (SLACK_FILE_ID.test(value)) return value;
  if (!URL.canParse(value)) return null;
  const url = new URL(value);
  if (url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  if (host !== "slack.com" && !host.endsWith(".slack.com")) return null;
  const segments = url.pathname.split("/").filter(Boolean);
  const kind = segments[0];
  if (kind === "docs" && segments.length >= 3 && SLACK_FILE_ID.test(segments[2]!)) return segments[2]!;
  if (kind === "files" && segments.length >= 3 && SLACK_FILE_ID.test(segments[2]!)) return segments[2]!;
  return null;
}

export interface SlackFileKindInput {
  readonly filetype?: string;
  readonly mimetype?: string;
}

/** Canvases come back from files.info as filetype `quip` or `canvas`. */
export function isSlackCanvas(file: SlackFileKindInput): boolean {
  const filetype = file.filetype?.toLowerCase();
  return filetype === "quip" || filetype === "canvas";
}

const TEXT_MIME_TYPES = new Set([
  "application/json",
  "application/xml",
  "application/x-yaml",
  "application/yaml",
  "application/javascript",
  "application/x-sh",
  "application/csv",
]);

const TEXT_FILE_TYPES = new Set(["text", "markdown", "md", "csv", "tsv", "json", "yaml", "yml", "xml", "html"]);

/** Whether the file's bytes are text the agent can read as a string. */
export function isTextualSlackFile(file: SlackFileKindInput): boolean {
  if (isSlackCanvas(file)) return true;
  const mime = file.mimetype?.toLowerCase().split(";")[0]?.trim();
  if (mime?.startsWith("text/")) return true;
  if (mime && TEXT_MIME_TYPES.has(mime)) return true;
  const filetype = file.filetype?.toLowerCase();
  return Boolean(filetype && TEXT_FILE_TYPES.has(filetype));
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
};

function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, body: string) => {
    if (body[0] === "#") {
      const hex = body[1] === "x" || body[1] === "X";
      const code = Number.parseInt(body.slice(hex ? 2 : 1), hex ? 16 : 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? match;
  });
}

/** Plain text of a canvas HTML export: block ends become line breaks, list items get "- ", tags go away. */
export function canvasHtmlToText(html: string): string {
  const text = html
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<\/(td|th)>/gi, "\t")
    .replace(/<\/(p|div|h[1-6]|ul|ol|tr|blockquote|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, "");
  return decodeEntities(text)
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\t+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export interface SlackFileReadRefusal {
  readonly code: string;
  readonly message: string;
  readonly suggestedAction: string;
}

/**
 * A Slack refusal for files.info, explained. `missing_scope` names the scope
 * and who installs it (the workspace admin reinstalls the app; the agent never
 * does). `file_not_found` means the bot cannot see the file, which is the usual
 * case for a file shared only between people.
 */
export function explainSlackFileReadError(slackError: string): SlackFileReadRefusal | null {
  if (slackError === "missing_scope") {
    return {
      code: "SLACK_MISSING_SCOPE",
      message: "O app do Ravi neste workspace não tem a permissão files:read (ler canvas também exige canvases:read).",
      suggestedAction:
        "Peça ao admin do workspace Slack que reinstale o app do Ravi com files:read e canvases:read; o agente não instala escopo. Enquanto isso, peça o conteúdo anexado como arquivo na conversa.",
    };
  }
  if (slackError === "file_not_found" || slackError === "file_deleted") {
    return {
      code: "SLACK_FILE_NOT_FOUND",
      message:
        "O bot do Ravi não enxerga esse arquivo ou canvas (não existe, foi apagado ou não foi compartilhado com o app).",
      suggestedAction:
        "Peça a quem tem o arquivo que o compartilhe num canal ou DM em que o app do Ravi está, ou que o anexe na conversa.",
    };
  }
  return null;
}
