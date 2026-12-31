// Premises of .github/workflows/release-signed.yml and release-catalog-expiry.yml
// that the signing code and the runbook rely on. The workflows never run in the
// private lab; this test reads the YAML (and the import graph of release/signer).
import { describe, expect, it } from "bun:test";
import { YAML } from "bun";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { prepareLogLines, TOOL_SHA_LABEL, TOOLS_FOR_LOG } from "../../release/signer/prepare.js";

type Step = {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  if?: string;
  with?: Record<string, unknown>;
  env?: Record<string, string>;
};
type Job = {
  needs?: string | string[];
  if?: string;
  environment?: string;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  outputs?: Record<string, string>;
  steps: Step[];
};
type Workflow = {
  on: Record<string, any>;
  permissions?: Record<string, string>;
  env?: Record<string, string>;
  concurrency?: { group: string; "cancel-in-progress": boolean };
  jobs: Record<string, Job>;
};

const repo = resolve(import.meta.dir, "../..");
const dir = join(repo, ".github/workflows");
const raw = (file: string) => readFileSync(join(dir, file), "utf8");
const wf = YAML.parse(raw("release-signed.yml")) as Workflow;
const expiry = YAML.parse(raw("release-catalog-expiry.yml")) as Workflow;
const expr = (body: string) => `$${"{{"} ${body} }}`;
const TRUSTED = ["plan", "sign", "verify", "promote"];
const stepIndex = (job: Job, pred: (s: Step) => boolean) => job.steps.findIndex(pred);
const runs = (job: Job, text: string) => stepIndex(job, (s) => !!s.run?.includes(text));

describe("release-signed.yml", () => {
  it("is triggered only by workflow_dispatch with the three validated inputs, and the plan job refuses any ref other than main first", () => {
    expect(Object.keys(wf.on)).toEqual(["workflow_dispatch"]);
    const inputs = wf.on.workflow_dispatch.inputs;
    expect(Object.keys(inputs)).toEqual(["version", "commit", "channel"]);
    expect(inputs.version).toMatchObject({ required: true, type: "string" });
    expect(inputs.commit).toMatchObject({ required: true, type: "string" });
    expect(inputs.channel).toMatchObject({ required: true, type: "choice", options: ["next", "stable"] });
    const first = wf.jobs.plan.steps[0];
    expect(first.env?.REF).toBe(expr("github.ref"));
    expect(first.run).toContain('test "$REF" = "refs/heads/main"');
    const plan = wf.jobs.plan.steps.find((s) => s.id === "plan")!;
    expect(plan.env).toMatchObject({
      INPUT_VERSION: expr("inputs.version"),
      INPUT_COMMIT: expr("inputs.commit"),
      INPUT_CHANNEL: expr("inputs.channel"),
    });
  });

  it("runs one release at a time, never cancelling one in progress", () => {
    expect(wf.concurrency).toEqual({ group: "ravi-release-signed", "cancel-in-progress": false });
  });

  it("has the expected jobs, edges and outputs (the expected generation comes from Prepare, before any remote write)", () => {
    expect(Object.keys(wf.jobs)).toEqual(["plan", "build", "attest", "sign", "verify", "promote", "alert"]);
    expect(wf.jobs.build.needs).toBe("plan");
    expect(wf.jobs.attest.needs).toEqual(["plan", "build"]);
    expect(wf.jobs.sign.needs).toEqual(["plan", "attest"]);
    expect(wf.jobs.verify.needs).toEqual(["plan", "sign"]);
    expect(wf.jobs.promote.needs).toEqual(["plan", "sign", "verify"]);
    expect(wf.jobs.alert.needs).toEqual(["plan", "build", "attest", "sign", "verify", "promote"]);
    expect(wf.jobs.plan.outputs).toEqual(
      Object.fromEntries(
        ["tag", "version", "commit", "channel", "signer_digest", "signer_commit"].map((k) => [
          k,
          expr(`steps.plan.outputs.${k}`),
        ]),
      ),
    );
    expect(wf.jobs.sign.outputs).toEqual({
      epoch: expr("steps.prepare.outputs.epoch"),
      bootstrap_sha256: expr("steps.prepare.outputs.bootstrap_sha256"),
      stage_sha256: expr("steps.prepare.outputs.stage_sha256"),
      attempted: expr("steps.publish.outputs.attempted"),
      publish: expr("steps.publish.outputs.publish"),
    });
    expect(wf.jobs.verify.env?.EXPECTED_EPOCH).toBe(expr("needs.sign.outputs.epoch"));
    expect(wf.jobs.verify.env?.BOOTSTRAP_SHA256).toBe(expr("needs.sign.outputs.bootstrap_sha256"));
    expect(wf.jobs.verify.env?.STAGE_SHA256).toBe(expr("needs.sign.outputs.stage_sha256"));
    expect(wf.jobs.promote.env?.EXPECTED_EPOCH).toBe(expr("needs.sign.outputs.epoch"));
    expect(wf.jobs.promote.env?.RELEASE_COMMIT).toBe(expr("needs.plan.outputs.commit"));
    expect(wf.jobs.promote.outputs).toEqual({ promotion: expr("steps.promote.outputs.promotion") });
  });

  it("verifies whenever a publication was attempted, promotes only after green sign AND verify, alerts on any failure", () => {
    expect(wf.jobs.verify.if).toBe(expr("always() && needs.sign.outputs.attempted == 'true'"));
    expect(wf.jobs.promote.if).toBe(
      expr(
        "!cancelled() && needs.plan.outputs.channel == 'latest' && needs.sign.result == 'success' && needs.verify.result == 'success'",
      ),
    );
    expect(wf.jobs.alert.if).toBe(
      expr("always() && (contains(needs.*.result, 'failure') || contains(needs.*.result, 'cancelled'))"),
    );
    const publish = wf.jobs.sign.steps.find((s) => s.id === "publish")!;
    const lines = publish
      .run!.split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    expect(lines[1]).toBe('echo "attempted=true" >> "$GITHUB_OUTPUT"');
    expect(publish.run).toContain("release/signer/publish.ts");
  });

  it("orders the signing job: Prepare -> Sign -> compare-and-swap -> orphan draft cleanup -> Publish", () => {
    const sign = wf.jobs.sign;
    const order = [
      runs(sign, "prepare.ts --prepare"),
      runs(sign, "sign-release.ts"),
      runs(sign, "prepare.ts --cas"),
      runs(sign, "prepare.ts --clean-draft"),
      runs(sign, "release/signer/publish.ts"),
    ];
    expect(order.every((i) => i > 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(sign.steps[order[0]].id).toBe("prepare");
  });

  it("starts from empty permissions and declares the minimum per job", () => {
    expect(wf.permissions).toEqual({});
    expect(wf.jobs.plan.permissions).toEqual({ contents: "read" });
    expect(wf.jobs.build.permissions).toEqual({ contents: "read" });
    expect(wf.jobs.attest.permissions).toEqual({ contents: "read", "id-token": "write", attestations: "write" });
    expect(wf.jobs.sign.permissions).toEqual({ contents: "write", attestations: "read" });
    expect(wf.jobs.verify.permissions).toEqual({ contents: "read" });
    expect(wf.jobs.promote.permissions).toEqual({ contents: "write" });
    expect(wf.jobs.alert.permissions).toEqual({});
    expect(JSON.stringify(wf.jobs.alert)).not.toMatch(/secrets\.|github\.token|GH_TOKEN|checkout/);
  });

  it("gives the key to exactly one step, which has no token, and the token never meets the key", () => {
    const secret = expr("secrets.RELEASE_SIGNING_KEY");
    expect(wf.jobs.sign.environment).toBe("release-signing");
    expect(wf.jobs.sign.env?.GH_TOKEN).toBeUndefined();
    for (const [id, job] of Object.entries(wf.jobs)) {
      if (id !== "sign") expect(JSON.stringify(job)).not.toContain("RELEASE_SIGNING_KEY");
      if (id !== "sign") expect(job.environment).toBeUndefined();
    }
    const keySteps = wf.jobs.sign.steps.filter((s) => JSON.stringify(s).includes("RELEASE_SIGNING_KEY"));
    expect(keySteps).toHaveLength(1);
    expect(keySteps[0].env).toEqual({ RELEASE_SIGNING_KEY: secret });
    expect(keySteps[0].run).toContain("--no-install --no-env-file --config=/dev/null release/signer/sign-release.ts");
    for (const s of wf.jobs.sign.steps.filter((s) => s.env?.GH_TOKEN))
      expect(s.env?.RELEASE_SIGNING_KEY).toBeUndefined();
  });

  it("runs signer code only from the main checkout (non-cone sparse, no repository config), the release commit only in build", () => {
    for (const id of TRUSTED) {
      const checkout = wf.jobs[id].steps.find((s) => s.uses?.startsWith("actions/checkout@"))!;
      expect(checkout.with?.ref).toBe(expr("github.sha"));
      expect(checkout.with?.["sparse-checkout-cone-mode"]).toBe(false);
      expect(checkout.with?.["sparse-checkout"]).toBe(expr("env.SIGNER_CHECKOUT"));
      for (const s of wf.jobs[id].steps.filter((s) => /(^|\s)bun\s/.test(s.run ?? ""))) {
        expect(s.run).toContain("bun --no-install --no-env-file --config=/dev/null release/signer/");
      }
    }
    const paths = wf.env!.SIGNER_CHECKOUT.split("\n").filter(Boolean);
    expect(paths.every((p) => p.startsWith("release/") || p.startsWith("src/"))).toBe(true);
    expect(paths.some((p) => /bunfig|package\.json|scripts\//.test(p))).toBe(false);
    const build = wf.jobs.build.steps.find((s) => s.uses?.startsWith("actions/checkout@"))!;
    expect(build.with?.ref).toBe(expr("needs.plan.outputs.commit"));
  });

  it("never restores a cached Bun: no-cache on every setup-bun, no cache action, and trusted jobs use a Bun pinned by sha256 before any bun call", () => {
    for (const w of [wf, expiry]) {
      for (const job of Object.values(w.jobs)) {
        for (const s of job.steps) {
          if (s.uses?.startsWith("oven-sh/setup-bun@")) expect(s.with?.["no-cache"]).toBe(true);
          expect(s.uses ?? "").not.toMatch(/^actions\/cache(\/|@)/);
          expect(s.with?.cache === undefined || s.with?.cache === false).toBe(true);
        }
      }
    }
    expect(wf.env!.BUN_ZIP_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(expiry.env).toEqual({ BUN_ZIP_URL: wf.env!.BUN_ZIP_URL, BUN_ZIP_SHA256: wf.env!.BUN_ZIP_SHA256 });
    expect(wf.env!.BUN_ZIP_URL).toBe(
      "https://github.com/oven-sh/bun/releases/download/bun-v1.3.11/bun-linux-x64-baseline.zip",
    );
    for (const job of [...TRUSTED.map((id) => wf.jobs[id]), expiry.jobs.expiry]) {
      expect(job.steps.some((s) => s.uses?.startsWith("oven-sh/setup-bun@"))).toBe(false);
      const pinned = stepIndex(job, (s) => !!s.run?.includes('echo "$BUN_ZIP_SHA256  $zip" | sha256sum -c -'));
      const firstBun = stepIndex(job, (s) => /(^|\s)bun --no-install/.test(s.run ?? ""));
      expect(pinned).toBeGreaterThan(0);
      expect(firstBun).toBeGreaterThan(pinned);
      expect(job.steps[pinned].run).toContain(
        'curl -sSfL --retry 3 --retry-all-errors --retry-delay 2 -o "$zip" "$BUN_ZIP_URL"',
      );
    }
  });

  it("pins every action by commit SHA, never persists credentials and never interpolates into run", () => {
    for (const w of [wf, expiry]) {
      for (const job of Object.values(w.jobs)) {
        for (const s of job.steps) {
          if (s.uses) expect(s.uses).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
          if (s.uses?.startsWith("actions/checkout@")) expect(s.with?.["persist-credentials"]).toBe(false);
          if (s.run) expect(s.run).not.toContain("${{");
        }
      }
    }
  });

  it("shows the approver only names derived from the plan, and keeps build artifacts for 30 days", () => {
    const upload = wf.jobs.build.steps.find((s) => s.uses?.startsWith("actions/upload-artifact@"))!;
    expect(upload.with?.["retention-days"]).toBe(30);
    const attest = wf.jobs.attest.steps;
    const check = attest.find((s) => s.run?.includes("expected.txt") && s.run.includes("diff"))!;
    expect(check.run).toContain('"ravi-$CHANNEL-$VERSION-$p.json"');
    const summary = attest.find((s) => s.run?.includes("GITHUB_STEP_SUMMARY"))!;
    expect(summary.run).toContain('done < "$RUNNER_TEMP/expected.txt"');
    expect(summary.run).not.toMatch(/sha256sum \*|ls /);
    expect(summary.run).toContain("$SIGNER_DIGEST");
  });
});

describe("05d0daa review premises", () => {
  it("in the signing job, the pinned Bun is fetched after the build data is in place and before Prepare and Sign", () => {
    const sign = wf.jobs.sign;
    const download = stepIndex(sign, (s) => !!s.uses?.startsWith("actions/download-artifact@"));
    const arrange = runs(sign, 'echo "W=$W" >> "$GITHUB_ENV"');
    const bun = stepIndex(sign, (s) => !!s.run?.includes('echo "$BUN_ZIP_SHA256  $zip" | sha256sum -c -'));
    expect(download).toBeGreaterThan(-1);
    expect(bun).toBeGreaterThan(arrange);
    expect(arrange).toBeGreaterThan(download);
    expect(runs(sign, "prepare.ts --prepare")).toBeGreaterThan(bun);
  });

  const alert = (env: Record<string, string>) => {
    const dir = mkdtempSync(join(tmpdir(), "ravi-alert-"));
    try {
      const summary = join(dir, "summary.md");
      const step = wf.jobs.alert.steps.find((s) => s.name?.startsWith("Alert"))!;
      const r = spawnSync("bash", ["-e", "-c", step.run!], {
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin", GITHUB_STEP_SUMMARY: summary, GITHUB_REPOSITORY: "filipexyz/ravi", ...env },
      });
      return { status: r.status, out: r.stdout, summary: readFileSync(summary, "utf8") };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it("alert: a red plan prints no command without a tag; missing outputs read 'não informado'", () => {
    const r = alert({ SIGN: "skipped" });
    expect(r.status).toBe(1);
    expect(r.summary).toContain("The plan produced no release identity");
    expect(r.summary).not.toContain("gh release view");
    expect(r.summary).toContain("publication attempted: não informado");
    expect(r.out).toContain("generation=não informado");
  });

  it("alert: a preserved draft says to dispatch the SAME version, other failures keep the corrective-release advice, the generation is shown", () => {
    const draft = alert({
      TAG: "v3.261222.1",
      CHANNEL: "next",
      SIGN: "failure",
      ATTEMPTED: "true",
      PUBLISH: "draft-preserved",
      EPOCH: "4",
    });
    expect(draft.summary).toContain("dispatch the SAME version again");
    expect(draft.summary).not.toContain("corrective release");
    // the published-release commands are not shown for an unpublished draft
    expect(draft.summary).not.toContain("git/ref/tags");
    expect(draft.summary).not.toContain("verify-published.ts");
    expect(draft.summary.split("\n").find((l) => l.startsWith("The draft of"))).toContain(
      "dispatch the SAME version again",
    );
    expect(draft.out).toContain("generation=4");
    const unknown = alert({
      TAG: "v3.261222.1",
      CHANNEL: "next",
      SIGN: "failure",
      ATTEMPTED: "true",
      PUBLISH: "unknown",
    });
    expect(unknown.summary).toContain("corrective release");
    expect(unknown.summary).toContain("expected generation: não informado");
    expect(unknown.summary).toContain("git/ref/tags/v3.261222.1");
    const withEpoch = alert({
      TAG: "v3.261222.1",
      CHANNEL: "next",
      SIGN: "failure",
      ATTEMPTED: "true",
      PUBLISH: "unknown",
      EPOCH: "4",
    });
    expect(withEpoch.summary).toContain("EXPECTED_EPOCH=4");
  });

  it("the tool hashes for a manual verification come from lines the Prepare PRINTS, quoted identically by the runbook and the alert (even without sign outputs)", () => {
    const report = { "ravi-bootstrap.js": "a".repeat(64), "ravi-stage-from-dir.js": "b".repeat(64) };
    const lines = prepareLogLines(4, report);
    expect(lines).toEqual([
      "expected-epoch 4",
      `tool-sha256 ravi-bootstrap.js ${"a".repeat(64)}`,
      `tool-sha256 ravi-stage-from-dir.js ${"b".repeat(64)}`,
    ]);
    expect(() => prepareLogLines(4, { "ravi-bootstrap.js": "a".repeat(64) })).toThrow(
      "no attested sha256 for ravi-stage-from-dir.js",
    );
    // the --prepare step prints them (a normal log does not show GITHUB_OUTPUT), before writing its outputs
    const prepare = readFileSync(join(repo, "release/signer/prepare.ts"), "utf8");
    const printed = prepare.indexOf("for (const line of prepareLogLines(epoch, report)) console.log(line);");
    expect(printed).toBeGreaterThan(prepare.indexOf('if (mode === "--prepare") {'));
    expect(printed).toBeLessThan(prepare.indexOf("appendFileSync(process.env.GITHUB_OUTPUT!"));
    const runbook = readFileSync(join(repo, "design/release-ci-operator.md"), "utf8");
    // no outputs of sign at all: only the plan identity
    const bare = alert({ TAG: "v3.261222.1", CHANNEL: "next", SIGN: "failure" });
    for (const name of TOOLS_FOR_LOG) {
      const quoted = `${TOOL_SHA_LABEL} ${name} <hash>`;
      expect(runbook).toContain(`\`${quoted}\``);
      expect(bare.summary).toContain(`\`${quoted}\``);
    }
    expect(runbook).toContain("a linha `expected-epoch <n>` do log do Prepare");
    expect(bare.summary).toContain("<the expected-epoch line of the Prepare log>");
    // the source is bound to the ATTEMPT that reached the publication (a rerun may rebuild other bytes)
    const binding =
      "Use as linhas `tool-sha256` do Prepare que chegou à publicação. Como alternativa, use a tabela attest vinculada aos artefatos efetivamente publicados. Em rerun parcial ela pode vir de tentativa anterior. Confira o plano e os identificadores. Se não puder vincular a fonte à publicação, interrompa a promoção.";
    expect(runbook).toContain(binding);
    expect(bare.summary).toContain(binding);
    expect(bare.summary).not.toContain("this SAME run");
    expect(runbook).toContain('gh run view "$ID" --repo filipexyz/ravi --attempt "$N" --json attempt,jobs,url');
  });

  it("the runbook demands the per-attempt binding of the tool hashes (two attempts can share the plan with different bytes)", () => {
    const runbook = readFileSync(join(repo, "design/release-ci-operator.md"), "utf8");
    for (const phrase of [
      "Procedimento por tentativa (um mesmo run pode ter várias tentativas com o mesmo plano e bytes diferentes)",
      "registre o ID do release, o ID do run, a tentativa que chegou à publicação, o SHA do dispatch, o SHA lançado, a época, os IDs dos artefatos e os hashes das duas ferramentas",
      "gh run list --repo filipexyz/ravi --workflow release-signed.yml --limit 100 --json databaseId,displayTitle,attempt,headSha,conclusion",
      'gh run view "$ID" --repo filipexyz/ravi --attempt "$N" --json attempt,jobs,url',
      "Use as linhas `tool-sha256` do Prepare que chegou à publicação.",
      "Em rerun parcial ela pode vir de tentativa anterior.",
      "Se não puder vincular a fonte à publicação, interrompa a promoção.",
      "Duas tentativas com o mesmo plano e hashes diferentes NÃO são divergência",
    ]) {
      expect(runbook).toContain(phrase);
    }
  });

  it("the runbook prescribes the LITE main ruleset, an approval account no agent holds, and the API refusal rehearsal", () => {
    const runbook = readFileSync(join(repo, "design/release-ci-operator.md"), "utf8");
    // environment: a distinct approval account, self-review prevented
    expect(runbook).toContain(
      "Revisor obrigatório: a **conta de aprovação** `<conta de aprovação>`, distinta da conta cujo token os agentes usam.",
    );
    expect(runbook).toContain('"Prevent self-review" **LIGADO**: a conta de aprovação nunca dispara releases.');
    expect(runbook).toContain("**na interface web, logado com a conta de aprovação** (seção 7). Nunca aprove por API");
    // rehearsal 4b: approving through the API with the agents' token must be refused
    expect(runbook).toContain("Com o token que os agentes usam, tente aprovar pela API:");
    expect(runbook).toContain("actions/runs/<id>/pending_deployments");
    expect(runbook).toContain("Aprovado = PARE: a conta de aprovação está errada.");
    // LITE ruleset of main, and the approver reads the signer diff himself
    expect(runbook).toContain(
      "**Ruleset de `main` (variante LITE da v1):** PR obrigatória (0 aprovações), Quality Gate obrigatório",
    );
    expect(runbook).toContain("sem force-push, sem exclusão, **sem bypass** (nem para a conta do Luís)");
    expect(runbook).toContain("Se o digest mudou, **não aprove sem ler você mesmo a mudança**");
    expect(runbook).toContain(
      "**Conta de aprovação:** se o revisor obrigatório for a mesma conta cujo token os agentes usam",
    );
    // environment branch rule, unchanged
    expect(runbook).toContain("Deployment branches and tags: Selected branches → só `main`, sem tags.");
    expect(runbook).toContain("(a) Prova DETERMINÍSTICA da regra do ambiente, por leitura da API");
    expect(runbook).toContain("`total_count` = 1");
  });

  it("the agents' token is not admin, and no key is installed before 3(e) and 4b pass", () => {
    const runbook = readFileSync(join(repo, "design/release-ci-operator.md"), "utf8");
    for (const phrase of [
      "O token que os agentes usam NÃO pode ser admin do repositório (PAT fine-grained ou App sem Administration; nunca o token clássico do dono, que é admin)",
      "Quem aplica esta seção e mexe em ambiente, ruleset e imutabilidade é o dono, com a credencial DELE, fora das máquinas de agentes.",
      "**Precondição dura:** nenhuma chave (de teste ou de produção) é instalada no ambiente antes de as etapas 3(e) e 4b do ensaio (seção 13) passarem.",
      "(e) Com o token que os agentes usam: `gh api repos/filipexyz/ravi --jq .permissions.admin` tem de dar `false`. `true` = PARE",
      "e com o token dos agentes sem poder de admin: Garantido DEPOIS de cumpridas as precondições da seção 7 e provadas pelos ensaios 3(e) e 4b (hoje o token dos agentes é admin e isto ainda NÃO vale)",
      "mas NÃO instale o segredo ainda (precondição dura da seção 7: só depois das etapas 3(e) e 4b)",
    ]) {
      expect(runbook).toContain(phrase);
    }
    expect(runbook).not.toContain("3(d)");
  });

  it("the API refusal rehearsal (4b) sits after the wait of step 4 and before the human approval of step 5, with evidence", () => {
    const runbook = readFileSync(join(repo, "design/release-ci-operator.md"), "utf8");
    const step4 = runbook.indexOf("4. **Primeiro release `next`.**");
    const step4b = runbook.indexOf("4b. **Recusa da aprovação pelo token dos agentes**");
    const step5 = runbook.indexOf("5. **Aprovação** humana");
    expect(step4).toBeGreaterThan(0);
    expect(step4b).toBeGreaterThan(step4);
    expect(step5).toBeGreaterThan(step4b);
    const block = runbook.slice(step4b, step5);
    for (const phrase of [
      "com o run da etapa 4 ESPERANDO no `sign`, antes da aprovação humana da etapa 5",
      "Antes: `gh api repos/filipexyz/ravi/actions/runs/<id>/pending_deployments` mostra a pendência do ambiente `release-signing`",
      "a conta revisora PELO ID",
      '"prevent self-review" ligado',
      "bypass desligado (`.can_admins_bypass` = false)",
      "o autor do dispatch distinto dela",
      "Depois: a mesma pendência continua presente",
      "Ausência de pendência, erro de transporte ou parâmetro inválido = prova INCONCLUSIVA: PARE, não passe.",
    ]) {
      expect(block).toContain(phrase);
    }
    expect(runbook.slice(step5, step5 + 400)).toContain(
      "gh api repos/filipexyz/ravi/actions/runs/<id>/approvals --jq '.[] | [.user.login,.state]'",
    );
  });

  it("each tool is bound to the APPROVED run that published it; the attestation alone does not prove approval", () => {
    const runbook = readFileSync(join(repo, "design/release-ci-operator.md"), "utf8");
    // the binding of §10 step 5 itself (the same approvals command also appears in §13 step 5)
    const step5 = runbook.slice(
      runbook.indexOf("**A atestação sozinha NÃO prova aprovação**"),
      runbook.indexOf("6. Como esse usuário, importe"),
    );
    expect(step5).toContain(
      "`gh api repos/filipexyz/ravi/actions/runs/<id>/approvals --jq '.[] | [.user.login,.state]'` dá `<conta de aprovação>  approved`",
    );
    expect(step5).toContain("diferente ou ausente: PARE.");
    for (const phrase of [
      "**A atestação sozinha NÃO prova aprovação**",
      "tem de ser IGUAL à linha `tool-sha256 <nome> <hash>` do Prepare da tentativa que publicou este release",
      "`gh api repos/filipexyz/ravi/actions/runs/<id>/approvals --jq '.[] | [.user.login,.state]'` dá `<conta de aprovação>  approved`",
      "depois de conferir a atestação E a amarra ao run aprovado do passo 5",
      "Na VM, confira a atestação das ferramentas E a amarra ao run aprovado (seção 10, passo 5)",
      "confira a atestação E a amarra ao run aprovado (seção 10, passo 5), importe os arquivos da `.3`",
    ]) {
      expect(runbook).toContain(phrase);
    }
  });

  it("the first hop starts after steps 1 to 6 without --fresh, and recovery needs no new import, anchor or catalog", () => {
    const runbook = readFileSync(join(repo, "design/release-ci-operator.md"), "utf8");
    const spec = readFileSync(join(repo, "design/first-migration-legacy.md"), "utf8").replace(/\s+/g, " ");
    for (const phrase of [
      "**Preparar a migração** de uma instalação legada elegível: execute os passos 1 a 6 desta seção na MESMA conta, como o usuário do Ravi, com o release `next` escolhido",
      "PULE o passo 7 (a instalação nova com `--fresh`) e NUNCA use `--fresh` sobre uma instalação A",
      "**Voltar de um salto interrompido** (outro procedimento)",
      "`bun --no-install --no-env-file --config=/dev/null ravi-bootstrap.js --next --execute`, sem `--fresh`",
      "use o bootstrap autenticado que já está retido",
      "NÃO exija nova importação, nova âncora nem catálogo válido para a volta ao legado",
      "rode-o com o prefixo completo `bun --no-install --no-env-file --config=/dev/null`",
    ]) {
      expect(runbook).toContain(phrase);
    }
    for (const phrase of [
      "PREPARE the migration: run steps 1 to 6 of the release runbook §10 in the SAME account, as the Ravi user",
      "WITHOUT step 7, and NEVER `--fresh` over an install A",
      "RETURN from an interrupted hop (a separate procedure): use the authenticated bootstrap already retained",
      "No new import, new anchor or\ncatalog update is required",
      "run them with the full prefix `bun --no-install --no-env-file --config=/dev/null`",
      "Com primeiro salto pendente e daemon PM2 ausente, R pode ler a âncora, os registros locais e a prova de vida. Recusa antes de chamar `pm2 jlist`, adquirir o lock, decidir a direção ou alterar o estado (exit 1). restabeleça o PM2, confira que não restam processos do Ravi órfãos e repita a prévia.",
    ]) {
      expect(spec).toContain(phrase.replace(/\s+/g, " "));
    }
  });

  it("attempt selection, expiry after the cleanup and the reach of the cache contract are written down", () => {
    const runbook = readFileSync(join(repo, "design/release-ci-operator.md"), "utf8");
    for (const phrase of [
      "Selecione a tentativa pelo ID do release efetivamente publicado",
      "`draft-preserved` e `unknown` NÃO bastam para dizer que uma tentativa publicou",
      "Se a identidade da tentativa não puder ser estabelecida, interrompa a promoção.",
      "desligue de novo o agendamento",
      "religue depois do primeiro release de produção",
      "não cobre job só com `secrets.` e permissão de leitura",
      "não workflows reutilizáveis",
      'o runner reconhece "release gerenciado" pela convenção de caminho `<estado>/distribution/releases/`',
      "o release é o da versão escolhida no passo 2 da seção 1 (o passo 1 escolhe o commit; ou o da cabeça do canal na data), e a comparação é contra o Prepare DELE",
      "- V9: PM2 que morre depois da prova de vida",
    ]) {
      expect(runbook).toContain(phrase);
    }
  });

  it("round 4: the refusal without PM2, the discard line, the return decision, the attestation and the key install say exactly what holds", () => {
    const runbook = readFileSync(join(repo, "design/release-ci-operator.md"), "utf8");
    const spec = readFileSync(join(repo, "design/first-migration-legacy.md"), "utf8").replace(/\s+/g, " ");
    for (const phrase of [
      "depois `--recover --execute`; se a prévia exigir aprovação de descarte, rode a linha completa que o R imprime, com o token da transação.",
      "a decisão da volta não depende da âncora nem do catálogo (o R lê a âncora só para o aviso inicial; a política de recuperação é vazia)",
      "**A atestação sozinha NÃO prova aprovação**: o workflow executado na ref `main` atesta os artefatos do commit selecionado, depois do build e antes da aprovação.",
      "só agora o dono, na máquina limpa, usa a cópia protegida da chave de teste (restaurando-a a partir da cópia offline, se o arquivo local já foi descartado)",
      "e SÓ ENTÃO conclui o descarte local. Nenhum segredo vai para a máquina dos agentes.",
    ]) {
      expect(runbook).toContain(phrase);
    }
    for (const phrase of [
      "Com primeiro salto pendente e daemon PM2 ausente, R pode ler a âncora, os registros locais e a prova de vida. Recusa antes de chamar `pm2 jlist`, adquirir o lock, decidir a direção ou alterar o estado (exit 1).",
      "if the preview requires a discard approval, run the full line R prints, with the transaction's token.",
      "the decision of the return depends on neither the anchor nor the catalog (R reads the anchor only for the initial notice; the recovery policy is empty)",
    ]) {
      expect(spec).toContain(phrase);
    }
    // promises that no longer hold, and internal references, are gone
    for (const gone of ["nada é lido", "parecer da F3-Codex", "rehearsal table in the PR", "a recuperação não os lê"]) {
      expect(runbook + spec).not.toContain(gone);
    }
  });

  it("runs are named by version, so the approved run of the previous release can be found", () => {
    expect((wf as unknown as Record<string, string>)["run-name"]).toBe(
      `Release ${expr("inputs.version")} (${expr("inputs.channel")})`,
    );
    const plan = readFileSync(join(repo, "release/signer/plan.ts"), "utf8");
    expect(plan).toContain("compare the digest with the plan summary of the APPROVED run of the previous release");
    expect(raw("release-signed.yml")).toContain(
      "compare the digest with the plan summary of the approved run of the previous release",
    );
  });
});

describe("release-catalog-expiry.yml", () => {
  it("runs daily and on demand, without secrets, from the checkout of main", () => {
    expect(expiry.on).toEqual({ schedule: [{ cron: "17 9 * * *" }], workflow_dispatch: {} });
    expect(expiry.permissions).toEqual({});
    expect(expiry.jobs.expiry.permissions).toEqual({ contents: "read" });
    expect(raw("release-catalog-expiry.yml")).not.toMatch(/secrets\./);
    const checkout = expiry.jobs.expiry.steps.find((s) => s.uses?.startsWith("actions/checkout@"))!;
    expect(checkout.with?.ref).toBe("main");
    expect(expiry.jobs.expiry.steps.at(-1)!.run).toBe(
      "bun --no-install --no-env-file --config=/dev/null release/signer/expiry-check.ts",
    );
  });
});

// The static import closure of release/signer/*.ts: every file Bun evaluates in the
// trusted jobs BEFORE the key leaves the environment.
function importClosure(entries: string[]) {
  const seen = new Set<string>();
  const bare = new Set<string>();
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = readFileSync(join(repo, file), "utf8");
    expect(text).not.toMatch(/\bimport\s*\(/);
    for (const m of text.matchAll(/^\s*(?:import|export)\s+(?!type\b)(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/gm)) {
      const spec = m[1];
      if (spec.startsWith(".")) visit(relative(repo, resolve(repo, dirname(file), spec.replace(/\.js$/, ".ts"))));
      else bare.add(spec);
    }
  };
  entries.forEach(visit);
  return { files: [...seen].sort(), bare: [...bare].sort() };
}
const signerEntries = readdirSync(join(repo, "release/signer"))
  .filter((f) => f.endsWith(".ts"))
  .map((f) => `release/signer/${f}`);
const owners = readFileSync(join(repo, ".github/CODEOWNERS"), "utf8")
  .split("\n")
  .map((l) => l.trim())
  .filter((l) => l && !l.startsWith("#"))
  .map((l) => l.split(/\s+/));
const owned = (file: string) =>
  owners.some(
    ([p, ...who]) => who.includes("@filipexyz") && (p.endsWith("/") ? `/${file}`.startsWith(p) : `/${file}` === p),
  );
const inList = (list: string[], file: string) => list.some((p) => (p.endsWith("/") ? file.startsWith(p) : file === p));

describe("signer import closure", () => {
  it("stays inside SIGNER_CHECKOUT and inside CODEOWNERS, with no package other than Bun and Node builtins", () => {
    const closure = importClosure(signerEntries);
    expect(closure.files).toContain("src/utils/account-home.ts");
    expect(closure.files).toContain("src/fs/safe-realpath.ts");
    const checkout = wf.env!.SIGNER_CHECKOUT.split("\n").filter(Boolean);
    for (const file of closure.files) {
      expect(inList(checkout, file), `${file} outside SIGNER_CHECKOUT`).toBe(true);
      expect(owned(file), `${file} not under CODEOWNERS`).toBe(true);
    }
    for (const entry of checkout)
      expect(owned(entry.replace(/\/$/, "") + (entry.endsWith("/") ? "/x" : "")), entry).toBe(true);
    expect(closure.bare.every((b) => b === "bun" || b.startsWith("node:"))).toBe(true);
  });

  it("the expiry job's sparse checkout holds the closure of expiry-check.ts", () => {
    const closure = importClosure(["release/signer/expiry-check.ts"]);
    const checkout = expiry.jobs.expiry.steps.find((s) => s.uses?.startsWith("actions/checkout@"))!;
    const list = String(checkout.with?.["sparse-checkout"]).split("\n").filter(Boolean);
    for (const file of closure.files) expect(inList(list, file), file).toBe(true);
    for (const file of closure.files) expect(owned(file), file).toBe(true);
    // exactly the closure (outside release/signer/) plus the anchor: nothing extra to review
    const outside = closure.files.filter((f) => !f.startsWith("release/signer/"));
    expect([...list].sort()).toEqual(["release/signer/", "release/trust-anchor.json", ...outside].sort());
  });

  it("the offline importer's import closure is under CODEOWNERS", () => {
    const closure = importClosure(["scripts/release/stage-from-dir.ts"]);
    expect(closure.files).toContain("src/distribution/catalog-fetch.ts");
    expect(closure.files).toContain("src/cloud-auth/store-lock.ts");
    for (const file of closure.files) expect(owned(file), `${file} not under CODEOWNERS`).toBe(true);
  });

  it("CODEOWNERS covers the workflows, itself and the release scripts", () => {
    for (const f of [
      ".github/workflows/release-signed.yml",
      ".github/workflows/release-catalog-expiry.yml",
      ".github/CODEOWNERS",
      "release/trust-anchor.json",
      "scripts/release/stage-from-dir.ts",
      "bunfig.toml",
    ]) {
      expect(owned(f), f).toBe(true);
    }
  });
});

describe("one owner of v3.* releases", () => {
  const files = readdirSync(dir).filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"));

  it("no workflow uses pull_request_target", () => {
    for (const f of files) expect(raw(f)).not.toMatch(/pull_request_target/);
  });

  it("exactly one workflow can create a release or a v3 tag: release-signed.yml", () => {
    const creators = files.filter((f) =>
      /gh release create|release\/signer\/publish\.ts|publish-release\.sh|action-gh-release|create-release|git tag |refs\/tags\/v/.test(
        raw(f),
      ),
    );
    expect(creators).toEqual(["release-signed.yml"]);
    expect(files).not.toContain("version.yml");
    expect(files).not.toContain("release.yml");
    expect(files).not.toContain("release-github.yml");
  });
});
