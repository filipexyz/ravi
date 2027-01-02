"use client";

import { ExternalLink, Plus, Wallet } from "lucide-react";
import { useState } from "react";

import { useWorkspace } from "@/features/shell/workspace";
import type { CloudCreditEntry, CloudCredits } from "@/server/console/cloud-agents/types";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { CodeBlock } from "@/ui/copy";
import { Field, FormMessage, Input } from "@/ui/form";
import { Panel, Section } from "@/ui/layout";
import Link from "@/ui/link";
import { List, ListRow } from "@/ui/list";
import { Dialog } from "@/ui/overlay";
import { EmptyState, Notice, Skeleton } from "@/ui/states";
import { RelativeTime } from "@/ui/time";
import { useToast } from "@/ui/toast";

import { cloudErrorText, useCloudCredits, useTopUpCredits } from "./api";
import { AdminOnlyNote, CloudFrame, CloudLoadError, CloudProjectGate, cloudTabPath, type CloudScope } from "./cloud-frame";
import { creditEntryLabel, formatBrl, formatSignedBrl, formatUsd } from "./format";
import { parseTopupBrl } from "./forms";

export function CloudCreditsScreen({ projectId }: { projectId: string }) {
  return <CloudProjectGate projectRef={projectId}>{(scope) => <CreditsArea scope={scope} />}</CloudProjectGate>;
}

/** The rate as people read it: "US$ 1 = R$ 5,43". */
export function fxText(rate: string | null) {
  const value = rate === null ? Number.NaN : Number(rate);
  return Number.isFinite(value) && value > 0 ? `US$ 1 = ${formatBrl(value)}` : null;
}

function CreditsArea({ scope }: { scope: CloudScope }) {
  const { organization } = useWorkspace();
  const credits = useCloudCredits();
  const canManage = scope.availability.canManageKey;
  const [topUpOpen, setTopUpOpen] = useState(false);
  return (
    <CloudFrame
      actions={
        canManage && credits.data ? (
          <Button icon={Plus} onClick={() => setTopUpOpen(true)}>
            Add credits
          </Button>
        ) : null
      }
      scope={scope}
      tab="credits"
    >
      {credits.isPending ? (
        <Skeleton className="h-40 w-full" />
      ) : credits.isError ? (
        <CloudLoadError error={credits.error} onRetry={() => void credits.refetch()} role={organization.roleLabel} what="Ravi credits" />
      ) : (
        <CreditsBody canManage={canManage} credits={credits.data} projectId={scope.project.id} />
      )}
      {topUpOpen ? <TopUpDialog onClose={() => setTopUpOpen(false)} /> : null}
    </CloudFrame>
  );
}

function CreditsBody({ canManage, credits, projectId }: { canManage: boolean; credits: CloudCredits; projectId: string }) {
  const rate = fxText(credits.fxRate);
  const waiting = credits.entries.filter((entry) => entry.kind === "topup" && entry.status === "pending" && (entry.paymentUrl || entry.pixCopyPaste));
  return (
    <div className="space-y-6">
      {credits.mode === "byok" ? (
        <Notice title="Runs don't use credits right now" tone="info">
          The organization pays with its own Anthropic key. Credits are spent only when{" "}
          <Link className="text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink" href={cloudTabPath(projectId, "settings")}>
            Settings
          </Link>{" "}
          switches runs to Ravi credits.
        </Notice>
      ) : null}

      <Panel as="section" padded>
        <h2 className="text-sm text-ink-3">Balance</h2>
        <p className={`font-display text-3xl font-semibold tracking-tight ${credits.balanceBrl < 0 ? "text-err" : "text-ink"}`}>{formatBrl(credits.balanceBrl)}</p>
        <p className="mt-1 text-[13px] text-ink-3">
          {formatBrl(credits.monthSpentBrl)} spent this month{rate ? ` · ${rate}` : ""}. A run starts only when the balance covers its budget.
        </p>
      </Panel>

      {waiting.length ? (
        <Section title={waiting.length === 1 ? "A top-up waits for payment" : `${waiting.length} top-ups wait for payment`}>
          {waiting.map((entry) => (
            <PixPayment entry={entry} key={entry.id} />
          ))}
        </Section>
      ) : null}

      <Section title="History">
        {credits.entries.length === 0 ? (
          <EmptyState
            description={canManage ? "Add credits with Pix. Each run in credits mode then shows here with what it cost." : "Top-ups and runs paid with credits show here."}
            icon={Wallet}
            title="No credits yet"
          />
        ) : (
          <List label="Credits history">
            {credits.entries.map((entry) => (
              <EntryRow entry={entry} key={entry.id} projectId={projectId} />
            ))}
          </List>
        )}
      </Section>
      {canManage ? null : <AdminOnlyNote>Only owners and admins add credits.</AdminOnlyNote>}
    </div>
  );
}

function EntryRow({ entry, projectId }: { entry: CloudCreditEntry; projectId: string }) {
  const label = creditEntryLabel(entry);
  const rate = fxText(entry.fxRate);
  return (
    <ListRow
      description={
        <>
          {entry.usd !== null ? <span>{formatUsd(entry.usd)}</span> : null}
          {entry.usd !== null && rate ? <span> at {rate}</span> : null}
          {entry.runId ? (
            <>
              {entry.usd !== null ? " · " : null}
              <Link className="hover:text-ink hover:underline" href={`/p/${projectId}/cloud/runs/${entry.runId}`}>
                Open the run
              </Link>
            </>
          ) : null}
        </>
      }
      meta={<RelativeTime value={entry.postedAt ?? entry.createdAt} />}
      title={
        <span className="flex min-w-0 items-center gap-2">
          <span className="truncate">{label.label}</span>
          <span className={`font-normal tabular-nums ${entry.amountBrl < 0 ? "text-ink-2" : "text-ok"}`}>{formatSignedBrl(entry.amountBrl)}</span>
          {entry.status === "posted" ? null : <Badge tone={label.tone}>{label.status}</Badge>}
        </span>
      }
    />
  );
}

/** How to pay a Pix charge: the payment page, or the copy-paste code for a bank app. */
function PixPayment({ entry }: { entry: CloudCreditEntry }) {
  return (
    <Panel className="space-y-3" padded>
      <p className="text-sm text-ink">
        {formatBrl(entry.amountBrl)} with Pix, asked <RelativeTime value={entry.createdAt} />. The credit shows up a moment after you pay.
      </p>
      {entry.paymentUrl ? (
        <Button external href={entry.paymentUrl} icon={ExternalLink} rel="noreferrer" target="_blank" variant="primary">
          Open the payment page
        </Button>
      ) : null}
      {entry.pixCopyPaste ? <CodeBlock code={entry.pixCopyPaste} copyLabel="Copy the Pix code" label="Pix copy and paste" /> : null}
    </Panel>
  );
}

function TopUpDialog({ onClose }: { onClose: () => void }) {
  const topUp = useTopUpCredits();
  const toast = useToast();
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  const charge = topUp.data ?? null;
  const close = () => {
    topUp.reset();
    onClose();
  };
  const formId = "cloud-credits-topup-form";
  return (
    <Dialog
      className="max-w-lg"
      description={charge ? "Pay it in your bank app. You can close this; the charge stays under Credits until it's paid." : "Ravi creates a Pix charge for the organization. Credits are in R$ and runs are taken at list price, with no markup."}
      footer={
        charge ? (
          <Button onClick={close} variant="primary">
            Done
          </Button>
        ) : (
          <>
            <Button onClick={close} variant="ghost">
              Cancel
            </Button>
            <Button form={formId} loading={topUp.isPending} type="submit" variant="primary">
              Create Pix charge
            </Button>
          </>
        )
      }
      onClose={close}
      open
      title={charge ? "Pay with Pix" : "Add credits"}
    >
      {charge ? (
        <PixPayment entry={charge} />
      ) : (
        <form
          className="space-y-4"
          id={formId}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            const parsed = parseTopupBrl(amount);
            if (parsed.error !== null) {
              setError(parsed.error);
              return;
            }
            setError(null);
            topUp.mutate(parsed.value, {
              onSuccess: (entry) => {
                if (!entry) {
                  toast.show("The charge is created. Find it under Credits.");
                  close();
                }
              },
            });
          }}
        >
          <Field error={error} hint="From R$ 20,00 to R$ 5.000,00." label="Amount (R$)">
            {(props) => (
              <Input
                {...props}
                autoFocus
                className="w-40"
                inputMode="decimal"
                onChange={(event) => {
                  topUp.reset();
                  setAmount(event.target.value);
                }}
                placeholder="100,00"
                value={amount}
              />
            )}
          </Field>
          {topUp.isError ? <FormMessage>{cloudErrorText(topUp.error)}</FormMessage> : null}
        </form>
      )}
    </Dialog>
  );
}
