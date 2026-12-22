// Generates the PRODUCTION release-signing key pair. Run it on a CLEAN machine
// (never on a host suspected of compromise), as a normal user:
//
//   bun --no-install --no-env-file --config=/dev/null release/signer/keygen.ts <private-key-dir>
//
// Writes <dir>/ravi-release-signing.pem (Ed25519 private key, mode 0600) and
// release/trust-anchor.json (public key + generation floor: the key anchor the
// installer ships). Prints the fingerprint, the exact command to install the key
// in the protected GitHub environment, and what to do with the local copy.
// It never prints the private key. The key must never go through chat, an agent
// turn or a log.
import { generateKeyPairSync } from "node:crypto";
import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, rmSync, writeSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { formatFingerprint } from "../../src/distribution/anchor-fingerprint.js";
import { fingerprint, publicHex } from "./release-tools.js";

export function checkKeyDir(dir: string, uid = process.getuid?.()) {
  if (uid === 0) throw new Error("keygen refuses to run as root");
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("key directory must be a real directory");
  if (stat.mode & 0o077) throw new Error("key directory must not be accessible by group or others (chmod 700)");
  if (uid !== undefined && stat.uid !== uid) throw new Error("key directory must belong to the current user");
}

// File operations, injectable so the tests can make each one fail. `which` says
// whether the operation is on the private key or on the anchor; `beforeOpen` lets a
// test create the destination between the existence check and the exclusive open.
export type Which = "key" | "anchor";
export type KeygenIo = {
  beforeOpen: (which: Which, path: string) => void;
  writeSync: (fd: number, data: Uint8Array, which: Which) => number;
  fsyncSync: (fd: number, which: Which) => void;
  closeSync: (fd: number, which: Which) => void;
};
export const nodeIo: KeygenIo = {
  beforeOpen: () => {},
  writeSync: (fd, data) => writeSync(fd, data),
  fsyncSync: fd => fsyncSync(fd),
  closeSync: fd => closeSync(fd),
};

const EXCLUSIVE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

// Opens `path` exclusively and records the creation BEFORE anything else can fail;
// then writes everything, fsyncs and closes, reporting the first failure.
function writeNew(path: string, data: Uint8Array, mode: number, which: Which, io: KeygenIo, created: Set<string>) {
  io.beforeOpen(which, path);
  const fd = openSync(path, EXCLUSIVE, mode);
  created.add(path);
  let failure: unknown = null;
  try {
    const written = io.writeSync(fd, data, which);
    if (written !== data.length) throw new Error(`short write of the ${which} (${written} of ${data.length} bytes)`);
    io.fsyncSync(fd, which);
  } catch (cause) {
    failure = cause;
  }
  try {
    io.closeSync(fd, which);
  } catch (cause) {
    failure ??= cause;
  }
  if (failure) throw failure;
}

// Every destination is checked BEFORE the private key exists. Any failure after
// that (partial or failed write, fsync or close of EITHER file, a destination that
// appeared before its exclusive open) removes ONLY the files this attempt created,
// each cleanup tried independently: no orphan private key, no anchor without its
// key, and a file that is not ours is never removed. A new attempt then works.
export function generate(dir: string, anchorPath: string, io: KeygenIo = nodeIo) {
  checkKeyDir(dir);
  const keyPath = join(dir, "ravi-release-signing.pem");
  if (existsSync(keyPath)) throw new Error(`refusing to overwrite ${keyPath}`);
  if (existsSync(anchorPath)) throw new Error(`refusing to overwrite ${anchorPath}: the key is never replaced by this tool (runbook section 9)`);
  mkdirSync(dirname(anchorPath), { recursive: true });
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = Buffer.from(privateKey.export({ type: "pkcs8", format: "pem" }) as string);
  const hex = publicHex(publicKey);
  const created = new Set<string>();
  try {
    writeNew(keyPath, pem, 0o600, "key", io, created);
    writeNew(anchorPath, Buffer.from(JSON.stringify({ publicKey: hex, epoch: 1 }, null, 2) + "\n"), 0o644, "anchor", io, created);
  } catch (cause) {
    const leftovers: string[] = [];
    for (const path of [anchorPath, keyPath]) {
      if (!created.has(path)) continue;
      try {
        rmSync(path, { force: true });
      } catch {
        leftovers.push(path);
      }
    }
    if (leftovers.length) throw new Error(`${(cause as Error)?.message ?? cause}; could not remove ${leftovers.join(", ")}: delete by hand (runbook section 8)`);
    throw cause;
  }
  return { keyPath, publicKey: hex, fingerprint: fingerprint(hex) };
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir || process.argv.length !== 3) throw new Error("usage: keygen <private-key-dir>");
  const anchorPath = resolve(import.meta.dir, "../trust-anchor.json");
  const r = generate(resolve(dir), anchorPath);
  console.log(`Âncora de confiança: impressão digital ${r.fingerprint}`);
  console.log(`ANOTE EM PAPEL agora (é com ela que cada instalação confere a âncora): ${formatFingerprint(r.fingerprint)}`);
  console.log(`Âncora pública escrita em: ${anchorPath} (vai para o repositório e para cada release)`);
  console.log(`Chave privada: ${r.keyPath} (modo 0600)`);
  console.log("");
  console.log("Instalar no ambiente protegido do GitHub (lê do arquivo, nada passa pelo terminal):");
  console.log(`  gh secret set RELEASE_SIGNING_KEY --env release-signing --repo filipexyz/ravi < ${r.keyPath}`);
  console.log("");
  console.log("Depois: guarde DUAS cópias offline (dois dispositivos separados, fora da rede) e apague este arquivo local:");
  console.log(`  shred -u ${r.keyPath}   # ou rm -P no macOS`);
}
