"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { api, ApiError } from "@/lib/api/client";
import type { SalasPreview } from "@/server/admin/entitlements-salas";
import { Badge } from "@/ui/badge";
import { Button } from "@/ui/button";
import { Field, Textarea } from "@/ui/form";
import { Panel, Section } from "@/ui/layout";
import { Dialog } from "@/ui/overlay";

const unavailable = {
  managed_elsewhere: "Managed by another source or a schedule, so it can’t be changed here.",
  inactive: "Salas can only be enabled for an active client.",
};

function HowAccessWorks({ state, open = false }: { state: SalasPreview; open?: boolean }) {
  return (
    <details className="text-sm text-ink-2" open={open}>
      <summary className="cursor-pointer text-ink">How access works</summary>
      <ul className="mt-2 list-disc space-y-1 pl-5">
        <li>Create rooms: {state.roleKeys.join(", ") || "no role"} ({state.eligibleMembers} active {state.eligibleMembers === 1 ? "member holds" : "members hold"} it).</li>
        <li>Join: anyone signed in who can read the project.</li>
        <li>Host or end: only the room owner.</li>
      </ul>
    </details>
  );
}

export function ManageSalasSection({ organizationId }: { organizationId: string }) {
  const holdId = useId();
  const path = `/api/console/manage/billing/clients/${encodeURIComponent(organizationId)}/salas`;
  const [review, setReview] = useState<SalasPreview | null>(null);
  const [reason, setReason] = useState("");
  const [message, setMessage] = useState("");
  const [verified, setVerified] = useState<boolean | null>(null);
  const query = useQuery({
    queryKey: ["manage", "salas", organizationId],
    queryFn: async ({ signal }) => {
      const data = await api.get<SalasPreview>(path, { signal });
      if (data.organization.id !== organizationId) throw new Error("Unexpected client");
      return data;
    },
    retry: false,
    gcTime: 0,
  });

  function close() {
    setReview(null);
    setReason("");
  }

  const change = useMutation({
    retry: false,
    mutationFn: async (snapshot: SalasPreview) => {
      const enabled = !snapshot.enabled;
      await api.post(path, { enabled, preview: snapshot.preview, confirmed: true, reason: reason.trim() });
      return enabled;
    },
    onSettled: async (enabled, error) => {
      const result = await query.refetch();
      close();
      setVerified(null);
      if (error instanceof ApiError && error.status === 409) {
        setMessage("The scope changed. Review the latest details before confirming again.");
      } else if (error || enabled === undefined || result.isError || result.data?.enabled !== enabled) {
        setMessage("Change not confirmed. Check the current status before trying again.");
      } else {
        setVerified(enabled);
        setMessage(enabled ? "Salas enabled for this organization." : "Salas revoked for this organization.");
      }
    },
  });
  const state = query.data;
  const stale = review && (query.isError || state?.preview !== review.preview);
  const denied = query.error instanceof ApiError && query.error.status === 403;

  return (
    <Section title="Salas">
      <Panel className="space-y-3 p-4 text-sm text-ink">
        {query.isPending ? <p role="status">Checking Salas access…</p> : denied ? (
          <p>Only a platform operator signed in directly can manage Salas in Manage → Clients → client → Salas.</p>
        ) : query.isError || !state ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="alert">Couldn’t verify Salas access.</p>
            <Button loading={query.isFetching} onClick={() => void query.refetch()} variant="secondary">Check again</Button>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <strong>Organization</strong>
                <Badge tone={state.enabled ? "ok" : "neutral"}>{state.enabled ? "Enabled" : "Off"}</Badge>
              </div>
              {state.preview && !state.blocked ? (
                <Button onClick={() => { setMessage(""); setReview(state); }} variant="secondary">
                  {state.enabled ? "Review revocation" : "Review activation"}
                </Button>
              ) : (
                <Button aria-describedby={state.blocked ? holdId : undefined} disabled variant="secondary">
                  {state.enabled ? "Review revocation" : "Review activation"}
                </Button>
              )}
            </div>
            {state.blocked ? <p id={holdId}>{unavailable[state.blocked]}</p> : null}
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-line p-3">
              <span>Privacy controls</span>
              <Badge tone="neutral">In this release</Badge>
            </div>
            <HowAccessWorks state={state} />
          </>
        )}
        {message && (verified === null || (!query.isError && state?.enabled === verified)) ? <p role="status">{message}</p> : null}
      </Panel>
      {review ? (
        <Dialog
          open
          title={review.enabled ? "Revoke Salas?" : "Enable Salas?"}
          onClose={() => { if (!change.isPending) close(); }}
          footer={
            <>
              <Button disabled={change.isPending} onClick={close} variant="secondary">Cancel</Button>
              <Button
                disabled={Boolean(stale) || reason.trim().length < 3 || change.isPending}
                loading={change.isPending}
                onClick={() => change.mutate(review)}
                variant={review.enabled ? "danger" : "primary"}
              >
                {review.enabled ? "Revoke Salas" : "Enable Salas"}
              </Button>
            </>
          }
        >
          <div className="space-y-4 text-sm">
            <p className="break-words"><strong>{review.organization.name}</strong> · {review.organization.slug}</p>
            <p>{review.enabled
              ? "Access stops across all projects in this organization. Roles and saved data stay unchanged."
              : "This applies to the entire organization, across all projects. It does not change roles or billing."}</p>
            <HowAccessWorks open state={review} />
            <Field label="Reason for the audit log">
              {props => <Textarea {...props} disabled={change.isPending} maxLength={500} minLength={3}
                onChange={event => setReason(event.target.value)} required value={reason} />}
            </Field>
            {stale && !change.isPending ? <p role="alert">Details changed. Close and review again.</p> : null}
          </div>
        </Dialog>
      ) : null}
    </Section>
  );
}
