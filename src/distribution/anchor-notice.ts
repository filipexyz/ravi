// B2 of the 3rd security re-read (operator's decision of 22/12): R and the trust anchor are release assets of
// the repository, so the initial trust is the repository's. R prints the anchor's fingerprint before any
// effect, and the operator compares it with the one noted when the key was generated. The fingerprint itself
// (format shared with the key generator and the signer) is anchor-fingerprint.ts; this module reads the
// operator's anchor file and holds R's notice and gate.
import { basename, dirname, join } from "node:path";
import { publicKeyFingerprint } from "./anchor-fingerprint.js";
import { hostPlatform, readOperatorFile, trustFileNames, validateAnchor, type Anchor } from "./artifact.js";

export type AnchorFingerprint = { hex: string; grouped: string; epoch: number };

/** Reads the anchor file with the same checks as every operator trust file and returns its fingerprint. */
export function anchorFileFingerprint(anchorFile: string): AnchorFingerprint {
  const anchor = validateAnchor(readOperatorFile(basename(anchorFile), dirname(anchorFile)) as Anchor);
  return { ...publicKeyFingerprint(anchor.publicKey), epoch: anchor.epoch };
}

/** The operator's anchor file for this host (in the account home, never redirected by HOME or the state). */
export function operatorAnchorFile(accountHome: string, platform = hostPlatform()): string {
  return join(accountHome, trustFileNames(platform).anchor);
}

/**
 * What R prints at the start of --next, --stable and --recover: the fingerprint lines, or the refusal (nothing
 * done yet) when the anchor cannot be read or holds no valid key. `accountHome` is resolved by UID by the caller.
 */
export function anchorNotice(
  accountHome: string | null,
  platform?: Parameters<typeof operatorAnchorFile>[1],
): { ok: true; text: string } | { ok: false; text: string } {
  let file: string | null = null;
  try {
    if (!accountHome) throw new Error("home da conta desconhecida");
    file = operatorAnchorFile(accountHome, platform);
    const fp = anchorFileFingerprint(file);
    return {
      ok: true,
      text:
        `ravi: Âncora de confiança: impressão digital ${fp.hex}; confira com a que você anotou ao gerar a chave.\n` +
        `  ${fp.grouped}  (época ${fp.epoch}, ${file})\n` +
        // N1 (security review of PR #1516): R does not authenticate itself. R, the importer and the anchor came from
        // the same release; the operator's checks are the attestation of R and of the importer, and this fingerprint
        // against the one noted at key generation.
        "  Este programa não prova a própria origem: ele, o importador (ravi-stage-from-dir.js) e a âncora vieram do " +
        "mesmo release. Confira a atestação dos dois arquivos (gh attestation verify, como no runbook do release, " +
        "seção 10) e esta impressão digital contra a anotada na geração da chave.",
    };
  } catch (cause) {
    return noticeFailed(
      `ravi: não consegui ler a âncora de confiança (${file ?? "sem arquivo"}: ${(cause as Error).message}). ` +
        "Nada foi mudado. Próximo passo: instale de novo a âncora que veio com este release (arquivo do dono da " +
        "conta, modo 600) e rode de novo.",
    );
  }
}

// A refused notice is a plain value for R to print, not a surface response: built here so the catch only reports the cause.
function noticeFailed(text: string): { ok: false; text: string } {
  return { ok: false, text };
}

/**
 * What an unreadable anchor does to each entry of R. --next and --stable install or migrate to a release
 * authenticated by the anchor: they refuse. --recover never uses the anchor (the return to A reads only local
 * facts, B6): the customer's way out must work with a lost or corrupted anchor, so it only warns.
 */
export function anchorPolicyFor(selector: string): "refuse" | "warn" {
  return selector === "--recover" ? "warn" : "refuse";
}

export const ANCHOR_RECOVERY_WARNING =
  "ravi: aviso: âncora de confiança ilegível; a recuperação segue: a volta à instalação global não usa a âncora " +
  "(outras recuperações ainda precisam dela); reinstale-a antes da próxima atualização.";

/**
 * R's gate: prints the fingerprint, or, when the anchor cannot be read, the refusal (exit 1) or, for the
 * recovery, the warning and goes on. `print`/`exit` are injectable for tests.
 */
export function anchorGate(
  accountHome: string | null,
  onUnreadable: "refuse" | "warn",
  io: { print: (text: string) => void; exit: (code: number) => never } = {
    print: (text) => console.error(text),
    exit: (code) => process.exit(code),
  },
  platform?: Parameters<typeof operatorAnchorFile>[1],
): void {
  const notice = anchorNotice(accountHome, platform);
  if (notice.ok) {
    io.print(notice.text);
    return;
  }
  if (onUnreadable === "warn") {
    io.print(`${ANCHOR_RECOVERY_WARNING} (${notice.text.replace(/^ravi: /, "")})`);
    return;
  }
  io.print(notice.text);
  io.exit(1);
}
