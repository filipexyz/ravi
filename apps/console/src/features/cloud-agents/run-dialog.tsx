"use client";

import { Paperclip, Play, X } from "lucide-react";
import { useId, useRef, useState } from "react";

import { useOrgRouter } from "@/lib/org-href";
import type { CloudAgent } from "@/server/console/cloud-agents/types";
import { Button, IconButton } from "@/ui/button";
import { Field, FormMessage, Input, Textarea } from "@/ui/form";
import { Dialog } from "@/ui/overlay";

import { cloudErrorText, useStartCloudRun } from "./api";
import { formatBytes, formatUsd, parseBudgetInput } from "./format";
import { checkRunFiles, encodeRunFiles, mergeFiles, RUN_FILES_MAX_COUNT, RUN_INPUTS_DIR } from "./run-files";

/**
 * Starts a run of an agent: what to do, an optional budget and up to ten
 * files (3 MB together) it reads under /mnt/session/inputs. A run started
 * here reports only in the Console; it opens as soon as it exists.
 */
export function RunDialog({
  agent,
  initialPrompt = "",
  onClose,
  projectId,
}: {
  agent: CloudAgent;
  initialPrompt?: string;
  onClose: () => void;
  projectId: string;
}) {
  const router = useOrgRouter();
  const start = useStartCloudRun(projectId);
  const pickerId = useId();
  const picker = useRef<HTMLInputElement>(null);
  const [prompt, setPrompt] = useState(initialPrompt);
  const [budget, setBudget] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [promptError, setPromptError] = useState<string | null>(null);
  const [budgetError, setBudgetError] = useState<string | null>(null);
  const [encoding, setEncoding] = useState(false);
  // One key per dialog: a double submit starts one run.
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());
  const filesError = checkRunFiles(files);
  const total = files.reduce((sum, file) => sum + file.size, 0);

  const close = () => {
    start.reset();
    onClose();
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    const parsed = parseBudgetInput(budget);
    setPromptError(prompt.trim() ? null : "Say what the agent should do.");
    setBudgetError(parsed.error);
    if (!prompt.trim() || parsed.error || filesError) return;
    setEncoding(true);
    let encoded;
    try {
      encoded = files.length ? await encodeRunFiles(files) : undefined;
    } finally {
      setEncoding(false);
    }
    start.mutate(
      {
        agent: agent.id,
        prompt: prompt.trim(),
        idempotencyKey,
        ...(parsed.value !== null ? { budgetUsd: parsed.value } : {}),
        ...(encoded ? { files: encoded } : {}),
      },
      {
        onError: () => setIdempotencyKey(crypto.randomUUID()),
        onSuccess: ({ run }) => router.push(`/p/${projectId}/cloud/runs/${run.id}`),
      },
    );
  };

  const formId = "start-cloud-run-form";
  return (
    <Dialog
      className="max-w-lg"
      description={`The run acts as you and stops at its budget. ${agent.config.writes === "ask" ? "Changes through Ravi's tools wait for your approval." : "This agent makes changes without asking."} Its result stays here in the Console.`}
      footer={
        <>
          <Button onClick={close} variant="ghost">
            Cancel
          </Button>
          <Button form={formId} icon={Play} loading={encoding || start.isPending} type="submit" variant="primary">
            Start run
          </Button>
        </>
      }
      onClose={close}
      open
      title={`Run ${agent.name}`}
    >
      <form className="space-y-4" id={formId} noValidate onSubmit={(event) => void submit(event)}>
        <Field error={promptError} label="What should it do?">
          {(props) => (
            <Textarea
              {...props}
              autoFocus
              className="min-h-32"
              maxLength={100_000}
              onChange={(event) => {
                start.reset();
                setPrompt(event.target.value);
              }}
              placeholder="Summarize this week's open issues and draft a status update."
              value={prompt}
            />
          )}
        </Field>

        <div className="space-y-1.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-baseline gap-2 text-sm font-medium text-ink" htmlFor={pickerId}>
              Files for the agent
              <span className="text-xs font-normal text-ink-3">Optional</span>
            </label>
            <Button
              disabled={files.length >= RUN_FILES_MAX_COUNT}
              icon={Paperclip}
              onClick={() => picker.current?.click()}
              size="sm"
              variant="secondary"
            >
              Add files
            </Button>
          </div>
          <input
            aria-describedby={`${pickerId}-hint`}
            className="sr-only"
            id={pickerId}
            multiple
            onChange={(event) => {
              const added = Array.from(event.target.files ?? []);
              setFiles((current) => mergeFiles(current, added));
              event.target.value = "";
            }}
            ref={picker}
            tabIndex={-1}
            type="file"
          />
          {files.length ? (
            <ul aria-label="Files to send" className="divide-y divide-line overflow-hidden rounded-md border border-line">
              {files.map((file) => (
                <li className="flex items-center gap-2 px-3 py-1.5" key={`${file.name}-${file.size}-${file.lastModified}`}>
                  <span className="min-w-0 flex-1 truncate text-sm text-ink" title={file.name}>
                    {file.name}
                  </span>
                  <span className="shrink-0 text-xs text-ink-3">{formatBytes(file.size)}</span>
                  <IconButton
                    icon={X}
                    label={`Remove ${file.name}`}
                    onClick={() => setFiles((current) => current.filter((item) => item !== file))}
                    size="sm"
                  />
                </li>
              ))}
            </ul>
          ) : null}
          {filesError ? (
            <p className="text-[13px] text-err" id={`${pickerId}-hint`} role="alert">
              {filesError}
            </p>
          ) : (
            <p className="text-[13px] text-ink-3" id={`${pickerId}-hint`}>
              {files.length
                ? `${files.length} of ${RUN_FILES_MAX_COUNT} files, ${formatBytes(total)} of 3 MB. The agent reads them in ${RUN_INPUTS_DIR}.`
                : `Up to ${RUN_FILES_MAX_COUNT} files, 3 MB together. The agent reads them, without changing them, in ${RUN_INPUTS_DIR}.`}
            </p>
          )}
        </div>

        <Field error={budgetError} hint={`Leave empty for the agent's ${formatUsd(agent.config.budgetUsd)}. From US$ 0.50 to US$ 200.`} label="Budget (US$)" optional>
          {(props) => (
            <Input
              {...props}
              className="w-32"
              inputMode="decimal"
              onChange={(event) => setBudget(event.target.value)}
              placeholder={agent.config.budgetUsd.toFixed(2)}
              value={budget}
            />
          )}
        </Field>
        {start.isError ? <FormMessage>{cloudErrorText(start.error)}</FormMessage> : null}
      </form>
    </Dialog>
  );
}
