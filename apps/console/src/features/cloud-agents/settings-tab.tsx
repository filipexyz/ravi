"use client";

import { Trash2, Webhook } from "lucide-react";
import { useId, useState } from "react";

import { useWorkspace } from "@/features/shell/workspace";
import type { CloudBillingMode, CloudOrgSettings } from "@/server/console/cloud-agents/types";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { CodeBlock } from "@/ui/copy";
import { Field, FormMessage, Input } from "@/ui/form";
import { Panel } from "@/ui/layout";
import Link from "@/ui/link";
import { Dialog } from "@/ui/overlay";
import { Notice, Skeleton } from "@/ui/states";
import { RelativeTime } from "@/ui/time";
import { useToast } from "@/ui/toast";

import { cloudErrorText, useCloudSettings, useRemoveWebhookSecret, useSaveCloudSettings, useSetWebhookSecret } from "./api";
import { AdminOnlyNote, CloudFrame, CloudLoadError, CloudProjectGate, cloudTabPath, type CloudScope } from "./cloud-frame";
import { CloudAgentsCredentialPanel } from "./credential-panel";
import { billingModeLabel, formatUsd } from "./format";
import { parseUsdCap, parseWebhookSecret, parseWholeNumber } from "./forms";

export const DAILY_EVENT_RUNS_CAP = { min: 1, max: 1000, fallback: 200 } as const;

export function CloudSettingsScreen({ projectId }: { projectId: string }) {
  return <CloudProjectGate projectRef={projectId}>{(scope) => <SettingsArea scope={scope} />}</CloudProjectGate>;
}

function SettingsArea({ scope }: { scope: CloudScope }) {
  const { organization } = useWorkspace();
  const settings = useCloudSettings();
  const canManage = scope.availability.canManageKey;
  return (
    <CloudFrame scope={scope} tab="settings">
      <div className="space-y-6">
        <p className="text-sm text-ink-2">These settings apply to cloud agents in every project of {organization.name}.</p>
        {settings.isPending ? (
          <Skeleton className="h-48 w-full" />
        ) : settings.isError ? (
          <CloudLoadError error={settings.error} onRetry={() => void settings.refetch()} role={organization.roleLabel} what="billing, limits and webhook settings" />
        ) : (
          <>
            <BillingPanel canManage={canManage} projectId={scope.project.id} settings={settings.data} />
            <LimitsPanel canManage={canManage} settings={settings.data} />
            <WebhookPanel canManage={canManage} settings={settings.data} />
          </>
        )}
        <CloudAgentsCredentialPanel id="cloud-agents-key" title="Anthropic API key" />
        {canManage ? null : <AdminOnlyNote>Only owners and admins change these settings.</AdminOnlyNote>}
      </div>
    </CloudFrame>
  );
}

const MODES: Array<{ value: CloudBillingMode; hint: string }> = [
  { value: "byok", hint: "Runs use the organization's Anthropic API key, and Anthropic bills the organization. Ravi adds no fee." },
  { value: "credits", hint: "Runs use Ravi's key and are paid from prepaid credits in R$, at list price, with no markup." },
];

function BillingPanel({ canManage, projectId, settings }: { canManage: boolean; projectId: string; settings: CloudOrgSettings }) {
  const save = useSaveCloudSettings();
  const toast = useToast();
  const groupId = useId();
  const [mode, setMode] = useState<CloudBillingMode>(settings.billingMode);
  const changed = mode !== settings.billingMode;
  return (
    <Panel as="section" padded>
      <form
        className="space-y-3"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          save.mutate(
            { billingMode: mode },
            { onSuccess: () => toast.show(mode === "credits" ? "Runs are paid with Ravi credits now." : "Runs use the organization's own key now.") },
          );
        }}
      >
        <fieldset aria-describedby={`${groupId}-note`} className="space-y-2" disabled={!canManage || save.isPending}>
          <legend className="text-[15px] font-semibold text-ink">How runs are paid</legend>
          {MODES.map((item) => {
            const unavailable = item.value === "credits" && !settings.gatewayAvailable;
            return (
              <label
                className="flex cursor-pointer items-start gap-2.5 rounded-md border border-line px-3 py-2.5 has-[:checked]:border-ink has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60"
                key={item.value}
              >
                <input
                  checked={mode === item.value}
                  className="mt-0.5 size-4 shrink-0 accent-[var(--rv-ink)]"
                  disabled={unavailable}
                  name={`${groupId}-mode`}
                  onChange={() => {
                    save.reset();
                    setMode(item.value);
                  }}
                  type="radio"
                  value={item.value}
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-ink">{billingModeLabel(item.value)}</span>
                  <span className="block text-[13px] text-ink-3">
                    {item.hint}
                    {unavailable ? " Not offered on this Console yet." : ""}
                  </span>
                </span>
              </label>
            );
          })}
        </fieldset>
        <p className="text-[13px] text-ink-3" id={`${groupId}-note`}>
          Switching redeploys agents on their next run.{" "}
          {settings.billingMode === "credits" || mode === "credits" ? (
            <Link className="text-ink underline decoration-line-strong underline-offset-2 hover:decoration-ink" href={cloudTabPath(projectId, "credits")}>
              See the balance and top up in Credits
            </Link>
          ) : null}
        </p>
        {save.isError ? <FormMessage>{cloudErrorText(save.error)}</FormMessage> : null}
        {canManage ? (
          <div className="flex justify-end">
            <Button disabled={!changed} loading={save.isPending} type="submit" variant="primary">
              Save
            </Button>
          </div>
        ) : null}
      </form>
    </Panel>
  );
}

function LimitsPanel({ canManage, settings }: { canManage: boolean; settings: CloudOrgSettings }) {
  const save = useSaveCloudSettings();
  const toast = useToast();
  const capText = settings.monthlyCapUsd === null ? "" : String(settings.monthlyCapUsd);
  const dailyText = String(settings.dailyEventRunsCap);
  const [cap, setCap] = useState(capText);
  const [daily, setDaily] = useState(dailyText);
  const [errors, setErrors] = useState<{ cap?: string | null; daily?: string | null }>({});
  const changed = cap.trim() !== capText || daily.trim() !== dailyText;

  const submit = (event: React.FormEvent) => {
    event.preventDefault();
    const parsedCap = parseUsdCap(cap);
    const parsedDaily = parseWholeNumber(daily, DAILY_EVENT_RUNS_CAP.min, DAILY_EVENT_RUNS_CAP.max, DAILY_EVENT_RUNS_CAP.fallback);
    setErrors({ cap: parsedCap.error, daily: parsedDaily.error });
    if (parsedCap.error !== null || parsedDaily.error !== null) return;
    save.mutate({ monthlyCapUsd: parsedCap.value, dailyEventRunsCap: parsedDaily.value }, { onSuccess: () => toast.show("The limits are saved.") });
  };

  return (
    <Panel as="section" padded>
      <form className="space-y-4" noValidate onSubmit={submit}>
        <div className="space-y-0.5">
          <h2 className="text-[15px] font-semibold text-ink">Limits</h2>
          <p className="text-[13px] text-ink-3">
            {formatUsd(settings.monthSpentUsd)} spent this month
            {settings.monthlyCapUsd !== null ? ` of ${formatUsd(settings.monthlyCapUsd)}` : ""}. Each run still stops at its own budget.
          </p>
        </div>
        {settings.pausedAt ? (
          <Notice title="Cloud agents are paused for the rest of the month" tone="warn">
            {settings.pausedReason?.trim() || "The organization reached its monthly cap."} New runs, schedules and triggers wait until the 1st
            {canManage ? " or until you raise the cap." : " or until an owner or admin raises the cap."}
          </Notice>
        ) : null}
        <div className="grid gap-4 sm:grid-cols-2">
          <Field error={errors.cap} hint="When the month's spending reaches it, every agent pauses. Empty: no cap." label="Monthly cap (US$)">
            {(props) => (
              <Input
                {...props}
                disabled={!canManage}
                inputMode="decimal"
                onChange={(event) => {
                  save.reset();
                  setCap(event.target.value);
                }}
                placeholder="No cap"
                value={cap}
              />
            )}
          </Field>
          <Field error={errors.daily} hint="Runs that event triggers may start per day, across all triggers." label="Event runs per day">
            {(props) => (
              <Input
                {...props}
                disabled={!canManage}
                inputMode="numeric"
                onChange={(event) => {
                  save.reset();
                  setDaily(event.target.value);
                }}
                placeholder={String(DAILY_EVENT_RUNS_CAP.fallback)}
                value={daily}
              />
            )}
          </Field>
        </div>
        {save.isError ? <FormMessage>{cloudErrorText(save.error)}</FormMessage> : null}
        {canManage ? (
          <div className="flex justify-end">
            <Button disabled={!changed} loading={save.isPending} type="submit" variant="primary">
              Save limits
            </Button>
          </div>
        ) : null}
      </form>
    </Panel>
  );
}

function WebhookPanel({ canManage, settings }: { canManage: boolean; settings: CloudOrgSettings }) {
  const [secretOpen, setSecretOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const webhook = settings.webhook;
  return (
    <Panel as="section" padded>
      <div className="space-y-3">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 space-y-0.5">
            <h2 className="flex flex-wrap items-center gap-2 text-[15px] font-semibold text-ink">
              Provider webhook
              <Badge dot tone={webhook.configured ? "ok" : "neutral"}>
                {webhook.configured ? "On" : "Off"}
              </Badge>
            </h2>
            <p className="text-[13px] text-ink-3">
              With it, runs update the moment the provider reports, instead of on Ravi&apos;s next check. Add the address below as a webhook in the
              Anthropic Console for session events, then paste its signing secret here.
            </p>
          </div>
          {canManage ? (
            <div className="flex shrink-0 gap-2">
              {webhook.configured ? (
                <Button icon={Trash2} onClick={() => setRemoveOpen(true)} size="sm" variant="danger">
                  Remove
                </Button>
              ) : null}
              <Button icon={Webhook} onClick={() => setSecretOpen(true)} size="sm" variant={webhook.configured ? "secondary" : "primary"}>
                {webhook.configured ? "Replace secret" : "Add signing secret"}
              </Button>
            </div>
          ) : null}
        </div>
        {webhook.url ? <CodeBlock code={webhook.url} copyLabel="Copy the webhook address" label="Webhook address" /> : null}
        <p className="text-[13px] text-ink-3">
          {webhook.lastEventAt ? (
            <>
              Last event <RelativeTime value={webhook.lastEventAt} />.
            </>
          ) : webhook.configured ? (
            "No event has arrived yet."
          ) : (
            "Runs still update without it, within about a minute."
          )}
        </p>
      </div>
      {secretOpen ? <WebhookSecretDialog onClose={() => setSecretOpen(false)} replacing={webhook.configured} /> : null}
      <RemoveWebhookDialog onClose={() => setRemoveOpen(false)} open={removeOpen} />
    </Panel>
  );
}

function WebhookSecretDialog({ onClose, replacing }: { onClose: () => void; replacing: boolean }) {
  const save = useSetWebhookSecret();
  const toast = useToast();
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<string | null>(null);
  const close = () => {
    save.reset();
    setSecret("");
    onClose();
  };
  const formId = "cloud-webhook-secret-form";
  return (
    <Dialog
      description="Ravi checks every delivery with it and keeps it encrypted. It's never shown again."
      footer={
        <>
          <Button onClick={close} variant="ghost">
            Cancel
          </Button>
          <Button form={formId} loading={save.isPending} type="submit" variant="primary">
            Save secret
          </Button>
        </>
      }
      onClose={close}
      open
      title={replacing ? "Replace the signing secret" : "Add the signing secret"}
    >
      <form
        autoComplete="off"
        className="space-y-4"
        id={formId}
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          const parsed = parseWebhookSecret(secret);
          if (parsed.error !== null) {
            setError(parsed.error);
            return;
          }
          setError(null);
          save.mutate(parsed.value, {
            onSuccess: () => {
              toast.show("The webhook is on.");
              close();
            },
          });
        }}
      >
        <Field error={error} label="Signing secret">
          {(props) => (
            <Input
              {...props}
              autoCapitalize="none"
              autoComplete="new-password"
              autoCorrect="off"
              autoFocus
              className="font-mono text-[13px]"
              onChange={(event) => {
                save.reset();
                setSecret(event.target.value);
              }}
              placeholder="whsec_…"
              spellCheck={false}
              type="password"
              value={secret}
            />
          )}
        </Field>
        {save.isError ? <FormMessage>{cloudErrorText(save.error)}</FormMessage> : null}
      </form>
    </Dialog>
  );
}

function RemoveWebhookDialog({ onClose, open }: { onClose: () => void; open: boolean }) {
  const remove = useRemoveWebhookSecret();
  const toast = useToast();
  const close = () => {
    remove.reset();
    onClose();
  };
  return (
    <Dialog
      description="Ravi stops accepting deliveries. Runs still update on Ravi's own checks, within about a minute. Remove the webhook in the Anthropic Console too."
      footer={
        <>
          <Button onClick={close} variant="ghost">
            Keep it
          </Button>
          <Button
            loading={remove.isPending}
            onClick={() =>
              remove.mutate(undefined, {
                onSuccess: () => {
                  toast.show("The webhook is off.");
                  close();
                },
              })
            }
            variant="danger"
          >
            Remove
          </Button>
        </>
      }
      onClose={close}
      open={open}
      title="Remove the webhook secret?"
    >
      {remove.isError ? <FormMessage>{cloudErrorText(remove.error)}</FormMessage> : null}
    </Dialog>
  );
}

