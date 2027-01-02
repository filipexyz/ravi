// Browser flows of the standalone end-to-end run (see .github/workflows/standalone-e2e.yml).
//
//   node flows.mjs onboarding   first sign-in of the owner with the temporary password, forced password change
//   node flows.mjs approve      approve the device code `ravi login` printed
//   node flows.mjs messages     open the private page, ask in its text conversation, wait for the agent's reply, reopen
//
// Inputs come from the environment, never from argv, so no secret lands in a process list:
//   ORIGIN          https://<address>
//   OWNER_EMAIL, OWNER_PASSWORD (the temporary one), NEW_PASSWORD
//   SPKI            base64 SHA-256 of the server certificate's public key; the only certificate the browser trusts
//   OUT_DIR         screenshots and page text, kept as the run's artifact
//   STORAGE_STATE   where the signed-in session is written (onboarding) and read (approve)
//   USER_CODE       the code of `ravi login` (approve)
//   PAGE_URL, PAGE_MARKER  the published page and the text it shows (messages)
//   EXPECT_REPLY    a regular expression the agent's reply must match (messages)
//
// Run from a directory that has `playwright` in its node_modules.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright";

const env = (name) => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required`);
  return value;
};

const origin = env("ORIGIN");
const outDir = env("OUT_DIR");
mkdirSync(outDir, { recursive: true });

async function snapshot(page, name) {
  await page.screenshot({ path: join(outDir, `${name}.png`), fullPage: true }).catch(() => {});
  const text = await page.locator("body").innerText().catch(() => "");
  writeFileSync(join(outDir, `${name}.txt`), `${page.url()}\n\n${text}\n`);
}

function check(condition, message) {
  if (!condition) throw new Error(message);
  console.log(`ok: ${message}`);
}

async function launch(extra = {}) {
  // Pin the certificate of this installation; no global TLS bypass.
  const browser = await chromium.launch({ args: [`--ignore-certificate-errors-spki-list=${env("SPKI")}`] });
  const context = await browser.newContext({ ...extra });
  context.setDefaultTimeout(45_000);
  return { browser, context };
}

const consolePath = (url) => url.origin === origin && !/^\/(login|sign-in|sign-up|callback)(\/|$)/.test(url.pathname);

async function signIn(page, password) {
  await page.goto(`${origin}/`);
  // The Console sends an anonymous visitor to the IdP of the installation.
  await page.waitForURL((url) => url.port === "8443", { timeout: 60_000 });
  await snapshot(page, "01-idp-login");
  await page.locator("#username").fill(env("OWNER_EMAIL"));
  await page.locator("#password").fill(password);
  await page.locator("#kc-login").click();
}

async function onboarding() {
  const { browser, context } = await launch();
  try {
    const page = await context.newPage();
    await signIn(page, env("OWNER_PASSWORD"));

    // The password the installer printed is temporary: the IdP must ask for a new one before anything else.
    await page.locator("#password-new").waitFor();
    await snapshot(page, "02-update-password");
    check(true, "the first sign-in is stopped at 'update password'");
    await page.locator("#password-new").fill(env("NEW_PASSWORD"));
    await page.locator("#password-confirm").fill(env("NEW_PASSWORD"));
    await page.locator("#password-confirm").press("Enter");

    await page.waitForURL(consolePath, { timeout: 60_000 });
    await page.waitForLoadState("networkidle").catch(() => {});
    await snapshot(page, "03-console");
    check(new URL(page.url()).origin === origin, `signed in and landed on the Console (${new URL(page.url()).pathname})`);
    await context.storageState({ path: env("STORAGE_STATE") });

    // A second browser: the temporary password no longer works. The IdP says so, in words: staying on its page is not
    // proof of a refusal, the page could be anything.
    const other = await browser.newContext();
    other.setDefaultTimeout(45_000);
    const otherPage = await other.newPage();
    await signIn(otherPage, env("OWNER_PASSWORD"));
    await otherPage.getByText(/Invalid username or password/i).waitFor();
    await snapshot(otherPage, "04-old-password");
    check(await otherPage.locator("#password-new").count() === 0 && new URL(otherPage.url()).port === "8443", "the temporary password is refused after the change, with the IdP's own error");
    await other.close();

    // A third browser: the new password is the one that works, from a fresh session.
    const fresh = await browser.newContext();
    fresh.setDefaultTimeout(45_000);
    const freshPage = await fresh.newPage();
    await signIn(freshPage, env("NEW_PASSWORD"));
    await freshPage.waitForURL(consolePath, { timeout: 60_000 });
    await freshPage.waitForLoadState("networkidle").catch(() => {});
    await snapshot(freshPage, "05-new-password");
    check(new URL(freshPage.url()).origin === origin, "a fresh sign-in with the new password reaches the Console");
    await fresh.close();
  } finally {
    await browser.close();
  }
}

async function approve() {
  const { browser, context } = await launch({ storageState: env("STORAGE_STATE") });
  try {
    const page = await context.newPage();
    await page.goto(`${origin}/cli/authorize?user_code=${encodeURIComponent(env("USER_CODE"))}`);
    await page.getByRole("button", { name: "Approve", exact: true }).waitFor();
    await snapshot(page, "10-approve");
    const text = await page.locator("body").innerText();
    // The organization of the installation is the one the CLI would work in.
    check(/The CLI will work in/.test(text) && /Ravi Standalone/.test(text), "the approval page names the organization of this installation");
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await page.getByText("Ravi CLI approved").waitFor();
    await snapshot(page, "11-approved");
    check(true, "the device code is approved");
  } finally {
    await browser.close();
  }
}

// The text conversation of a page, through the Pages runtime's own chat endpoints, from the page itself: same origin, the
// owner's Pages session cookie, no token in the script. The agent of this machine answers through a Library request.
async function messages() {
  const { browser, context } = await launch({ storageState: env("STORAGE_STATE") });
  try {
    const target = new URL(env("PAGE_URL"));
    const page = await context.newPage();
    // Every top-level URL the sign-in to the private page goes through, kept with the evidence.
    const hops = [];
    page.on("framenavigated", (frame) => { if (frame === page.mainFrame()) hops.push(frame.url()); });
    try {
      await page.goto(target.toString());
      // The page text, not the URL: the sign-in may come back with a different path form or a query.
      await page.getByText(env("PAGE_MARKER")).waitFor({ timeout: 90_000 });
    } catch (error) {
      await snapshot(page, "20-page-failed");
      writeFileSync(join(outDir, "20-hops.json"), `${JSON.stringify(hops, null, 2)}\n`);
      throw new Error(`the private page did not open (${error.message.split("\n")[0]}); last URL ${page.url()}; hops ${JSON.stringify(hops)}`);
    }
    writeFileSync(join(outDir, "20-hops.json"), `${JSON.stringify(hops, null, 2)}\n`);
    check(new URL(page.url()).host === target.host, `the private page opened on its own host (${page.url()})`);
    await snapshot(page, "20-page");
    const question = `Pergunta de teste ${Date.now()}`;
    const result = await page.evaluate(async ({ question, waitMs }) => {
      const post = async (name, body) => {
        const response = await fetch(`/_ravi/chat/${name}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: response.status, json: await response.json().catch(() => null) };
      };
      const opened = await post("open", { path: location.pathname, kind: "private" });
      if (opened.status !== 200) return { step: "open", status: opened.status, json: opened.json };
      const roomId = opened.json.room.id;
      const sent = await post("send", { roomId, clientMessageId: crypto.randomUUID(), text: question });
      if (sent.status !== 200) return { step: "send", status: sent.status, json: sent.json };
      const askedSeq = sent.json?.message?.seq ?? 0;
      const deadline = Date.now() + waitMs;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        const listed = await post("list", { roomId, limit: 50 });
        const messages = listed.json?.messages ?? [];
        // The reply to this question: the agent's message after it, once it stopped streaming (the wire field is `text`).
        const reply = messages.find((message) => message.author?.type === "agent" && message.seq > askedSeq && message.status !== "streaming" && message.text);
        if (reply) return { step: "replied", roomId, question, turn: sent.json?.turn ?? null, reply: reply.text, replyStatus: reply.status, messages: messages.map((m) => ({ seq: m.seq, author: m.author?.type, status: m.status, text: m.text })) };
      }
      return { step: "timeout", roomId, question, turn: sent.json?.turn ?? null };
    }, { question, waitMs: 240_000 });
    writeFileSync(join(outDir, "21-conversation.json"), `${JSON.stringify(result, null, 2)}\n`);
    check(result.step === "replied", `the agent replied in the conversation (${result.step}${result.status ? ` ${result.status} ${JSON.stringify(result.json)}` : ""})`);
    check(new RegExp(env("EXPECT_REPLY")).test(result.reply), `the reply matches ${env("EXPECT_REPLY")}: ${JSON.stringify(result.reply)}`);
    check(Boolean(result.turn?.id), "the message started a turn");

    // Another tab with the same sign-in: the conversation is still there.
    const again = await context.newPage();
    await again.goto(target.toString());
    await again.getByText(env("PAGE_MARKER")).waitFor();
    const reopened = await again.evaluate(async () => {
      const response = await fetch("/_ravi/chat/open", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: location.pathname, kind: "private" }) });
      const json = await response.json().catch(() => null);
      return { status: response.status, roomId: json?.room?.id ?? null, texts: (json?.messages ?? []).map((m) => m.text) };
    });
    writeFileSync(join(outDir, "22-reopened.json"), `${JSON.stringify(reopened, null, 2)}\n`);
    check(reopened.status === 200 && reopened.roomId === result.roomId, "reopening finds the same conversation");
    check(reopened.texts.includes(question) && reopened.texts.includes(result.reply), "the question and the reply are both there after reopening");
  } finally {
    await browser.close();
  }
}

const flows = { onboarding, approve, messages };
const flow = flows[process.argv[2]];
if (!flow) {
  console.error(`usage: flows.mjs ${Object.keys(flows).join("|")}`);
  process.exit(64);
}
flow().catch((error) => {
  console.error(`FAILED: ${error.message}`);
  process.exit(1);
});
