/**
 * The fake WhatsApp sidecar process of the full-loop suite.
 *
 * The runner launches it exactly as it launches the real binary (`RAVI_WHATSAPP_SIDECAR_BIN`, the same arguments, the
 * same filtered environment, stdin/stdout JSON lines). It holds no protocol logic: it relays every line it reads on
 * stdin to the test's fake WhatsApp server over a local TCP socket, and every line the server sends back to stdout.
 * The server is the only fake in the loop; this process, the framing, the supervision and the restarts are real.
 *
 * The server's port is read from `fake-whatsapp-server.json`, next to the `--device-db` path the runner passes: the
 * runner gives the sidecar no Ravi variable, so a file in the instance directory is the one channel the test owns.
 */
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { dirname, join } from "node:path";

const argv = process.argv.slice(2);
const deviceDb = argv[argv.indexOf("--device-db") + 1];
if (!deviceDb) {
  process.stderr.write("fake sidecar: --device-db is required\n");
  process.exit(2);
}
const control = JSON.parse(readFileSync(join(dirname(deviceDb), "fake-whatsapp-server.json"), "utf8")) as {
  port: number;
};

const socket = connect({ host: "127.0.0.1", port: control.port });
socket.setNoDelay(true);
// The server learns which instance this process serves before any protocol line.
socket.write(`${JSON.stringify({ fakeSidecar: true, deviceDb, pid: process.pid })}\n`);
process.stdin.pipe(socket);
socket.pipe(process.stdout);
socket.on("close", () => process.exit(0));
socket.on("error", () => process.exit(1));
process.stdin.on("end", () => socket.end());
