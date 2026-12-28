// First module of a managed review, before the launcher or its imports.
// Only an externally isolated runner may start it. Names alone cannot attest isolation.
const allowed = new Set(["HOME", "TMPDIR", "PATH", "LANG", "LC_ALL", "TZ", "NODE_ENV", "NATS_SERVER_BIN"]);
// Bun also defines non-enumerable properties for settings absent from the environment.
if (Object.keys(process.env).some((name) => !allowed.has(name))) {
  throw new Error("REVIEW_CONTEXT_REFUSED: use static review. The runner must provide a minimal environment.");
}

// Process-local proof of this entry sequence, never inherited by a child.
Object.defineProperty(globalThis, Symbol.for("ravi.review.preload"), { value: import.meta.path });
