"use client";

import { useState } from "react";

import { sealCredential } from "@/shared/credentials/seal";
import type { CredentialPageState } from "@/server/credentials/intakes";

const MESSAGES: Record<Exclude<CredentialPageState["kind"], "form">, string> = {
  not_found: "Este link não existe. Peça um novo ao Ravi.",
  expired: "Este link expirou (vale dez minutos). Peça um novo ao Ravi.",
  used: "Este link já foi usado. Se precisar enviar de novo, peça um novo ao Ravi.",
  wrong_person: "Este link é de outra pessoa. Entre com a conta para a qual o Ravi pediu a credencial.",
};

/** The send got no answer: it may or may not have been accepted. */
const UNCONFIRMED =
  "Não foi possível confirmar o envio. Volte à conversa e peça ao Ravi para conferir este pedido antes de pedir outro.";

/** The refusal the Console answered (expired, used, wrong person), in the same words as the page. */
function submitFailureMessage(body: unknown): string {
  const code = body && typeof body === "object" ? (body as { code?: unknown }).code : undefined;
  if (code === "expired" || code === "used" || code === "wrong_person" || code === "not_found") return MESSAGES[code];
  return UNCONFIRMED;
}

export function CredentialIntakeScreen({ state, token }: { state: CredentialPageState; token: string }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [phase, setPhase] = useState<"idle" | "sending" | "sent" | "error">("idle");
  const [failure, setFailure] = useState<string>(UNCONFIRMED);

  if (state.kind !== "form") {
    return (
      <main className="mx-auto max-w-md p-6">
        <h1 className="text-lg font-semibold">Enviar credencial</h1>
        <p className="mt-3 text-sm">{MESSAGES[state.kind]}</p>
      </main>
    );
  }

  const ready = state.fields.every((field) => (values[field.name] ?? "").trim().length > 0);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (state.kind !== "form" || !ready) return;
    setPhase("sending");
    try {
      const envelope = await sealCredential({ requestId: state.requestId, publicKey: state.publicKey, fields: values });
      const response = await fetch("/api/credential-intakes/submit", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token, envelope }),
      });
      if (response.ok) {
        // Cleared only once accepted: a network error keeps what was typed.
        setValues({});
        setPhase("sent");
      } else {
        setFailure(submitFailureMessage(await response.json().catch(() => null)));
        setPhase("error");
      }
    } catch {
      // No answer: the Console may have accepted the envelope. Do not tell the person to ask again.
      setFailure(UNCONFIRMED);
      setPhase("error");
    }
  }

  if (phase === "sent") {
    return (
      <main className="mx-auto max-w-md p-6">
        <h1 className="text-lg font-semibold">Credencial enviada</h1>
        <p className="mt-3 text-sm">
          O valor saiu deste navegador cifrado para a sua instalação do Ravi. Volte à conversa: o Ravi confirma quando
          guardar.
        </p>
      </main>
    );
  }

  return (
    <main className="mx-auto max-w-md p-6">
      <h1 className="text-lg font-semibold">Enviar credencial</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        {state.label ?? state.target}: {state.reason}
      </p>
      <dl className="mt-3 space-y-1 text-sm">
        <div>
          <dt className="inline font-medium">Pedido por: </dt>
          <dd className="inline">{state.requester.name}</dd>
        </div>
        <div>
          <dt className="inline font-medium">Instalação: </dt>
          <dd className="inline">{state.requester.installation}</dd>
        </div>
        {state.requester.agent ? (
          <div>
            <dt className="inline font-medium">Agente: </dt>
            <dd className="inline">{state.requester.agent}</dd>
          </div>
        ) : null}
        <div>
          <dt className="inline font-medium">Impressão da chave: </dt>
          <dd className="inline font-mono">{state.keyFingerprint}</dd>
        </div>
      </dl>
      <p className="mt-2 text-xs text-muted-foreground">
        Confira se a impressão da chave é a mesma que o Ravi mostrou na conversa. Se for diferente, não envie. O valor é
        cifrado neste navegador para a instalação acima antes de sair desta página, e o Console guarda só o texto cifrado. O
        Ravi nunca pede credencial por mensagem.
      </p>
      <form className="mt-4 space-y-3" onSubmit={submit} autoComplete="off">
        {state.fields.map((field) => (
          <label key={field.name} className="block text-sm">
            <span className="font-medium">{field.label}</span>
            <input
              className="mt-1 w-full rounded border px-2 py-1 font-mono"
              type="password"
              name={field.name}
              autoComplete="off"
              spellCheck={false}
              value={values[field.name] ?? ""}
              onChange={(event) => setValues((current) => ({ ...current, [field.name]: event.target.value }))}
            />
          </label>
        ))}
        <button
          className="rounded bg-foreground px-3 py-1.5 text-sm text-background disabled:opacity-50"
          type="submit"
          disabled={!ready || phase === "sending"}
        >
          {phase === "sending" ? "Enviando..." : "Enviar"}
        </button>
        {phase === "error" ? (
          <p className="text-sm text-red-600">{failure}</p>
        ) : null}
      </form>
    </main>
  );
}
