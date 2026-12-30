import { expect, test } from "bun:test";
import { spawn } from "bun";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function run(script: string) {
  const dir = mkdtempSync(join(tmpdir(), "bridge-control-"));
  try {
    const env: NodeJS.ProcessEnv = { ...process.env, RAVI_STATE_DIR: dir };
    for (const key of Object.keys(env)) if (key.startsWith("RAVI_") && key !== "RAVI_STATE_DIR") delete env[key];
    const child = spawn([process.execPath, "-e", script], {
      cwd: join(import.meta.dir, "../.."),
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
    const stdout = await new Response(child.stdout).text(),
      stderr = await new Response(child.stderr).text();
    return { code: await child.exited, stdout, stderr };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const setup = `import {mkdirSync} from 'node:fs';import {randomUUID} from 'node:crypto';
  import {BridgeCommands} from './src/cli/commands/bridge.ts';
  import {getBridgeStore,bridgeStateDir} from './src/bridge/store.ts';import {runtimeIdentity} from './src/bridge/auth.ts';
  mkdirSync(bridgeStateDir(),{recursive:true});const identity=runtimeIdentity(bridgeStateDir()),store=getBridgeStore();
  const trust={id:randomUUID(),orgId:randomUUID(),installationId:randomUUID(),runtimeId:identity.runtimeId,issuer:'https://console.test',issuerPublicKey:identity.publicKey,issuerKeyId:'test',epoch:1,active:true};
  store.putEnrollment(trust);const cli=new BridgeCommands();
  const code=async(fn)=>{try{await fn();return 'ok'}catch(e){return e?.code??String(e)}};`;

test("bridge control: on needs --execute, then status shows it and off cuts it, all from the terminal", async () => {
  const result = await run(`${setup}
    const dry=await code(()=>cli.control('on',undefined,true,false));
    if(dry!=='WRITE_REQUIRES_EXECUTE'||store.operatorControl(trust.id)!==null)process.exit(2);
    const on=await cli.control('on',undefined,true,true);
    if(!on.enabled||on.enrollmentId!==trust.id||on.epoch!==1||!on.enabledBy.startsWith('terminal:'))process.exit(3);
    const status=await cli.control('status',undefined,true,false);
    if(!status.enabled)process.exit(4);
    const off=await cli.control('off',undefined,true,false);
    if(off.enabled||store.operatorControl(trust.id)!==null)process.exit(5);
    const bad=await code(()=>cli.control('maybe',undefined,true,false));
    if(bad!=='INVALID_STATE')process.exit(6);
    store.putEnrollment({...trust,active:false});
    const none=await code(()=>cli.control('on',undefined,true,true));
    if(none!=='ENROLLMENT_REQUIRED')process.exit(7);
    store.close();`);
  expect({ code: result.code, stderr: result.stderr.includes("UNHANDLED_ERROR") }).toEqual({
    code: 0,
    stderr: false,
  });
});

test("bridge control: a Console invocation can neither turn the switch on nor off", async () => {
  const result = await run(`${setup}
    const {withConsoleInvocation}=await import('./src/sdk/gateway/console-context.ts');
    const fake={grant:{enrollmentId:trust.id,scope:{kind:'installation'}},enrollment:trust,service:{store}};
    const on=await withConsoleInvocation(fake,()=>code(()=>cli.control('on',undefined,true,true)));
    if(on!=='CONTROL_TERMINAL_ONLY'||store.operatorControl(trust.id)!==null)process.exit(2);
    store.setOperatorControl(trust.id,1,'terminal:test');
    const off=await withConsoleInvocation(fake,()=>code(()=>cli.control('off',undefined,true,false)));
    if(off!=='CONTROL_TERMINAL_ONLY'||store.operatorControl(trust.id)===null)process.exit(3);
    store.close();`);
  expect(result.code).toBe(0);
});
