"use client";

import type { McpOAuthClientSummary } from "@/server/mcp/read-model";
import { CONSOLE_MCP_SCOPES, mcpClientDisplayName, mcpScopeCopy } from "@/server/mcp/scopes";
import Link from "@/ui/link";

/** The Console scopes in the order the consent screen lists them, each with its copy for "the app". */
const CONSOLE_SCOPE_IDS = [CONSOLE_MCP_SCOPES.read, CONSOLE_MCP_SCOPES.write, CONSOLE_MCP_SCOPES.skills] as const;

/**
 * What the bridges panel says about the Console MCP server of a bridge: the URL that reaches it, the two protocol generations
 * it answers, what a person grants on the consent screen (from the one scope catalog, `src/server/mcp/scopes.ts`), the
 * "Allow changes" switch and the organization's skills switch. Static text: the switch itself and its state are the panel's.
 * See `.ravi/specs/console/mcp-bridges/SPEC.md` (Console UI).
 */
export function BridgeConsoleNotes() {
  return (
    <div className="col gap-12 t-body">
      <p>
        One connect URL serves two MCP servers. The URL ending in <code className="t-mono">/mcp</code> reaches the local Ravi
        this bridge is attached to; the same URL ending in <code className="t-mono">/console/mcp</code> is the Console
        itself, used as the person who signs in from the app, with that person&apos;s own access.
      </p>
      <p>
        The Console server answers both MCP generations. Apps on the 2025 revisions start with <code>initialize</code> and
        confirm each change with a preview and a single-use token. Apps on 2026-07-28 may instead show the person a
        confirmation form, follow long calls as tasks, upload files when publishing a page, and receive Library skills.
      </p>
      <div className="col gap-4">
        <span>What a person grants when connecting an app:</span>
        <ul className="col gap-4">
          {CONSOLE_SCOPE_IDS.map((scope) => {
            const copy = mcpScopeCopy(scope, "the app");
            return (
              <li key={scope}>
                <code className="t-mono t-tiny">{scope}</code>: {copy?.text}
                {copy?.items ? (
                  <ul className="col gap-4">
                    {copy.items.map((item) => (
                      <li className="t-tiny t-mute" key={item.label}>
                        {item.label}: {item.text}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
      <p>
        &quot;Allow changes&quot; decides whether apps connected to a bridge may change data at all: off, they only read,
        whatever the person granted, and every change still waits for the person&apos;s confirmation when it is on. Turning
        it on takes write access to this project; anyone who can open this page can turn it off.
      </p>
      <p>
        Owners and admins choose in{" "}
        <Link className="text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink" href="/settings#mcp-skills">
          Organization settings
        </Link>{" "}
        whether apps receive the organization&apos;s published Library skills (on unless turned off).
      </p>
    </div>
  );
}

/**
 * An OAuth client as the consent card named it: a client metadata document client by the host the Worker read its document
 * from, a dynamically registered client by the name it gave itself, which nobody verified.
 */
export function OAuthClientCell({ client }: { client: McpOAuthClientSummary }) {
  return (
    <div className="col gap-4">
      {client.registrationKind === "cimd" && client.clientHost ? (
        <>
          <span className="t-strong">{client.clientHost}</span>
          <span className="t-tiny t-mute">
            <bdi>{mcpClientDisplayName(client.clientName)}</bdi> &middot; metadata document
            {client.metadataFetchedAt ? `, read ${new Date(client.metadataFetchedAt).toLocaleString()}` : ""}
          </span>
        </>
      ) : (
        <>
          <bdi>{mcpClientDisplayName(client.clientName)}</bdi>
          <span className="t-tiny t-mute">registered by the app; name not verified</span>
        </>
      )}
      <span className="t-mono t-tiny t-mute" style={{ overflowWrap: "anywhere" }}>
        {client.clientId}
      </span>
    </div>
  );
}
