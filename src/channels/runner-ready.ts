export function runnerReady(status: {
  running: boolean;
  outbound: { enabled: boolean; infrastructureReady: boolean; consuming: boolean };
  adapters: Array<{ status: string }>;
}) {
  return (
    status.running &&
    status.outbound.infrastructureReady &&
    (!status.outbound.enabled || status.outbound.consuming) &&
    status.adapters.every((a) => a.status === "connected" || a.status === "disabled")
  );
}

export function monitorRunner(status: () => Parameters<typeof runnerReady>[0], publish: (ready: boolean) => void) {
  return () => {
    try {
      publish(runnerReady(status()));
    } catch {
      // no-cause: A failed observation is not evidence of health; it is published as not ready.
      publish(false);
    }
  };
}

export function recentReady(receipt: { runnerReady?: boolean; readyAt?: number } | null, now = Date.now()) {
  return (
    receipt?.runnerReady === true &&
    typeof receipt.readyAt === "number" &&
    receipt.readyAt <= now &&
    now - receipt.readyAt < 5000
  );
}
