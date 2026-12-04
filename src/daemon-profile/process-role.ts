/**
 * Whether this process is the daemon. `ravi daemon profile` samples the process it runs in, so it must run inside
 * the daemon: an agent's turn reaches it through the gateway, but the operator's installed CLI runs commands in its
 * own process (`cli/operator-runtime.ts`) and would profile itself.
 */

let daemonProcess = false;

export function markDaemonProcess(): void {
  daemonProcess = true;
}

export function isDaemonProcess(): boolean {
  return daemonProcess;
}

/** @internal */
export function resetDaemonProcessForTests(value = false): void {
  daemonProcess = value;
}
