// Browser flows of the standalone end-to-end run (see .github/workflows/standalone-e2e.yml).
//
//   node flows.mjs onboarding   first sign-in of the owner with the temporary password, forced password change
//   node flows.mjs approve      approve the device code `ravi login` printed
//
// Inputs come from the environment, never from argv, so no secret lands in a process list:
//   ORIGIN          https://<address>
//   OWNER_EMAIL, OWNER_PASSWORD (the temporary one), NEW_PASSWORD
//   SPKI            base64 SHA-256 of the server certificate's public key; the only certificate the browser trusts
//   OUT_DIR         screenshots and page text, kept as the run's artifact
//   STORAGE_STATE   where the signed-in session is written (onboarding) and read (approve)
//   USER_CODE       the code of `ravi login` (approve)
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

const flows = { onboarding, approve };
const flow = flows[process.argv[2]];
if (!flow) {
  console.error(`usage: flows.mjs ${Object.keys(flows).join("|")}`);
  process.exit(64);
}
flow().catch((error) => {
  console.error(`FAILED: ${error.message}`);
  process.exit(1);
});
