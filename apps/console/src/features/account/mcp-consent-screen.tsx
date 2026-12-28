"use client";

import { AlertTriangle, Ban, Check, Plug } from "lucide-react";

import { mcpClientDisplayName, mcpScopeCopy } from "@/server/mcp/scopes";
import { DetailList } from "@/ui/layout";
import { IconTile, StandaloneCard } from "./state-card";

/**
 * The consent card for `/mcp/authorize`: who is asking, what it gets, and
 * where you go back to. `actions` is the existing consent form.
 * `withheldScopes` are scopes the app asked for that this bridge does not
 * give (the write scope on a bridge that does not allow changes); they are
 * listed apart, with the reason, and never granted.
 * `clientHost` is set for a client identified by a client metadata document:
 * the host its document was read from names it, and its name is secondary.
 * `clientAddress` is that document's full address (scheme, host and path),
 * shown in the App row: on a host many people publish under the host alone
 * says little, so the card vouches only for where the description was read.
 * Without them the client registered itself, and only has the name it gave,
 * which the card marks as not verified.
 */
export function McpConsentScreen({
  actions,
  bridgeName,
  clientAddress = null,
  clientHost = null,
  clientName: givenClientName,
  projectName,
  redirectUri,
  scopes,
  withheldScopes = [],
}: {
  actions: React.ReactNode;
  bridgeName: string;
  clientAddress?: string | null;
  clientHost?: string | null;
  clientName: string;
  projectName: string;
  redirectUri: string;
  scopes: string[];
  withheldScopes?: string[];
}) {
  // Who is asking, in the words the person can check: a verified host, or the self-given name. The name is the app's own
  // text: control and format characters are removed, and it is printed in <bdi> so a right-to-left name stays in place.
  const clientName = mcpClientDisplayName(givenClientName);
  const who = clientHost ?? clientName;
  return (
    <div className="mx-auto max-w-[520px] pt-2 sm:pt-6">
      <StandaloneCard>
        <IconTile icon={Plug} tone="info" />
        <h1 className="mt-4 font-display text-xl font-semibold tracking-tight text-ink">
          Allow <bdi>{who}</bdi> to use {bridgeName}?
        </h1>
        <p className="mt-1.5 text-sm text-ink-2">
          <bdi>{who}</bdi> is asking to connect to the {bridgeName} bridge in the {projectName} project, as you.
        </p>

        <div className="mt-6">
          <h2 className="text-sm font-medium text-ink">It will be able to</h2>
          <ul className="mt-2.5 space-y-2.5">
            {scopes.map((scope) => {
              // The copy comes from the one scope catalog (`src/server/mcp/scopes.ts`); the write scope lists what the
              // writes do, group by group, so a person sees every kind of change before allowing it.
              const copy = mcpScopeCopy(scope, who);
              const caution = Boolean(copy?.caution);
              const Icon = caution ? AlertTriangle : Check;
              return (
                <li className="flex gap-2.5" key={scope}>
                  <Icon aria-hidden className={caution ? "mt-0.5 shrink-0 text-warn" : "mt-0.5 shrink-0 text-ok"} size={16} />
                  <div className="min-w-0 text-sm">
                    <div className="text-ink">{copy?.text ?? "A permission this Console doesn't describe yet"}</div>
                    {copy?.items ? (
                      <ul className="mt-1 list-disc space-y-0.5 pl-4 text-[13px] text-ink-2">
                        {copy.items.map((item) => (
                          <li key={item.label}>
                            <span className="font-medium text-ink">{item.label}:</span> {item.text}
                          </li>
                        ))}
                      </ul>
                    ) : null}
                    {copy?.caution ? <div className="text-[13px] text-ink-2">{copy.caution}</div> : null}
                    <div className="font-mono text-xs break-all text-ink-3">{scope}</div>
                  </div>
                </li>
              );
            })}
          </ul>
        </div>

        {withheldScopes.length > 0 ? (
          <div className="mt-6">
            <h2 className="text-sm font-medium text-ink">It will not be able to</h2>
            <div className="mt-2.5 flex gap-2.5">
              <Ban aria-hidden className="mt-0.5 shrink-0 text-ink-3" size={16} />
              <div className="min-w-0 text-sm">
                <div className="text-ink">Make changes in the Console</div>
                <div className="text-[13px] text-ink-2">
                  <bdi>{who}</bdi> asked for this, but the bridge {bridgeName} only allows reading. A member who can change
                  this project (an owner, admin or developer, or a project admin or developer) can turn on &quot;Allow
                  changes&quot; in the bridge settings; connect again after that.
                </div>
                {withheldScopes.map((scope) => (
                  <div className="font-mono text-xs break-all text-ink-3" key={scope}>
                    {scope}
                  </div>
                ))}
              </div>
            </div>
          </div>
        ) : null}

        <DetailList
          className="mt-6 border-t border-line [&>div]:grid-cols-[104px_minmax(0,1fr)] [&>div]:gap-3 [&>div]:py-2.5 sm:[&>div]:grid-cols-[136px_minmax(0,1fr)]"
          items={[
            {
              label: "App",
              value: clientHost ? (
                <span className="block min-w-0">
                  <span className="block font-mono text-[13px] break-all text-ink">{clientAddress ?? clientHost}</span>
                  <span className="block text-[13px] text-ink-2">
                    Its description was read from this address, which is all the address vouches for: check that you
                    trust whoever publishes there. It calls itself <bdi>{clientName}</bdi>.
                  </span>
                </span>
              ) : (
                <span className="block min-w-0">
                  <bdi className="block break-all text-ink">{clientName}</bdi>
                  <span className="block text-[13px] text-ink-2">Name given by the app, not verified.</span>
                </span>
              ),
            },
            { label: "Bridge", value: bridgeName },
            { label: "Project", value: projectName },
            {
              label: "Sends you back to",
              value: (
<span className="block font-mono text-[13px] break-all text-ink">{redirectUri}</span>
              ),
            },
          ]}
        />

        <div className="mt-2 border-t border-line pt-6">{actions}</div>
      </StandaloneCard>
      <p className="mt-4 px-1 text-center text-[13px] text-ink-3">Only allow apps you trust. Nothing is shared if you deny.</p>
    </div>
  );
}

