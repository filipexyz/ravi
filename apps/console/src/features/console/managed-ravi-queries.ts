"use client";

import { useMutation, useQuery } from "@tanstack/react-query";

import { fetchJson, postJson } from "./queries";
import type {
  ManagedRaviAggregate,
  ManagedRaviCommandResponse,
  ManagedRaviInstancesData,
  ManagedRaviOperationAction,
  ManagedRaviSessionData,
  ManagedRaviSessionEventsData,
  RaviControlChatData,
  RaviControlInstallationsData,
  RaviControlMessageResponse,
  RaviControlOperationResponse,
} from "./types";

// The hooks of the managed Ravi and of Ravi Control: the screen managed-ravi-screen.tsx is the only file that uses them, and the
// managed-runtime module owns both (src/features/console/managed-ravi-*), so the open build prunes them together.

export type CreateManagedRaviInput = {
  displayName: string;
  idempotencyKey: string;
};

export type ManagedRaviOperationInput = {
  action: ManagedRaviOperationAction;
  backupRef?: string;
  idempotencyKey: string;
};

export type ManagedRaviCommandInput = {
  action: "session_sync" | "prompt_send" | "turn_interrupt";
  idempotencyKey: string;
  prompt?: string;
};

export type RaviControlMessageInput = {
  clientMessageId: string;
  idempotencyKey: string;
  replyToMessageId?: string;
  targetAgentId?: string;
  text: string;
};

export type RaviControlSyncInput = {
  idempotencyKey: string;
  targetAgentId?: string;
};

export type RaviControlInterruptInput = RaviControlSyncInput & {
  targetCommandId?: string;
};

export function useManagedRavis(projectId: string) {
  return useQuery({
    queryKey: ["console", "projects", projectId, "managed-ravis"],
    queryFn: () =>
      fetchJson<ManagedRaviInstancesData>(
        `/api/console/projects/${projectId}/managed-runtime/instances`,
      ),
    refetchInterval: (query) => {
      const items = query.state.data?.items ?? [];
      return items.some((item) => managedRaviIsTransitioning(item)) ? 1_500 : 10_000;
    },
  });
}

export function useManagedRavi(projectId: string, instanceId: string | null) {
  return useQuery({
    queryKey: ["console", "projects", projectId, "managed-ravis", instanceId],
    enabled: Boolean(instanceId),
    queryFn: () =>
      fetchJson<ManagedRaviAggregate>(
        `/api/console/projects/${projectId}/managed-runtime/instances/${instanceId as string}`,
      ),
    refetchInterval: (query) =>
      query.state.data && managedRaviIsTransitioning(query.state.data) ? 1_000 : 5_000,
  });
}

export function useCreateManagedRavi(projectId: string) {
  return useMutation({
    mutationFn: (input: CreateManagedRaviInput) =>
      postJson<ManagedRaviAggregate>(
        `/api/console/projects/${projectId}/managed-runtime/instances`,
        input,
      ),
  });
}

export function useManagedRaviOperation(projectId: string, instanceId: string) {
  return useMutation({
    mutationFn: (input: ManagedRaviOperationInput) =>
      postJson<ManagedRaviAggregate>(
        `/api/console/projects/${projectId}/managed-runtime/instances/${instanceId}/operations`,
        input,
      ),
  });
}

export function useManagedRaviSession(
  projectId: string,
  instanceId: string | null,
  options: { enabled?: boolean } = {},
) {
  return useQuery({
    queryKey: ["console", "projects", projectId, "managed-ravis", instanceId, "session"],
    enabled: (options.enabled ?? true) && Boolean(instanceId),
    queryFn: () =>
      fetchJson<ManagedRaviSessionData>(
        `/api/console/projects/${projectId}/managed-runtime/instances/${instanceId as string}/sessions/current`,
      ),
    refetchInterval: (query) => {
      const commands = query.state.data?.commands ?? [];
      return commands.some((command) => ["pending", "claimed", "running"].includes(command.status))
        ? 1_000
        : 5_000;
    },
  });
}

export function useManagedRaviEvents(
  projectId: string,
  instanceId: string | null,
  sessionId: string | null,
) {
  return useQuery({
    queryKey: ["console", "projects", projectId, "managed-ravis", instanceId, "sessions", sessionId, "events"],
    enabled: Boolean(instanceId && sessionId),
    queryFn: () =>
      fetchJson<ManagedRaviSessionEventsData>(
        `/api/console/projects/${projectId}/managed-runtime/instances/${instanceId as string}/sessions/${sessionId as string}/events?after=0&limit=100`,
      ),
    refetchInterval: 10_000,
  });
}

export function useManagedRaviCommand(
  projectId: string,
  instanceId: string,
  sessionId: string,
) {
  return useMutation({
    mutationFn: (input: ManagedRaviCommandInput) =>
      postJson<ManagedRaviCommandResponse>(
        `/api/console/projects/${projectId}/managed-runtime/instances/${instanceId}/sessions/${sessionId}/commands`,
        input,
      ),
  });
}

export function useRaviControlChat(
  projectId: string,
  instanceId: string | null,
  options: { enabled?: boolean } = {},
) {
  return useQuery({
    queryKey: ["console", "projects", projectId, "ravi-control", instanceId, "chat"],
    enabled: (options.enabled ?? true) && Boolean(instanceId),
    queryFn: () =>
      fetchJson<RaviControlChatData>(
        `/api/console/projects/${projectId}/ravi-control/instances/${instanceId as string}/chat`,
      ),
    refetchInterval: (query) =>
      query.state.data?.messages.some((message) =>
        ["queued", "accepted"].includes(message.status),
      )
        ? 1_000
        : 5_000,
  });
}

export function useRaviControlInstallations() {
  return useQuery({
    queryKey: ["console", "ravi-control", "installations"],
    queryFn: () =>
      fetchJson<RaviControlInstallationsData>(
        "/api/console/organizations/current/control/installations",
      ),
    refetchInterval: (query) =>
      query.state.data?.items.some((item) => managedRaviIsTransitioning(item))
        ? 1_500
        : 10_000,
  });
}

export function useSendRaviControlMessage(projectId: string, instanceId: string) {
  return useMutation({
    mutationFn: (input: RaviControlMessageInput) =>
      postJson<RaviControlMessageResponse>(
        `/api/console/projects/${projectId}/ravi-control/instances/${instanceId}/chat/messages`,
        input,
      ),
  });
}

export function useSyncRaviControlChat(projectId: string, instanceId: string) {
  return useMutation({
    mutationFn: (input: RaviControlSyncInput) =>
      postJson<RaviControlOperationResponse>(
        `/api/console/projects/${projectId}/ravi-control/instances/${instanceId}/chat/sync`,
        input,
      ),
  });
}

export function useInterruptRaviControlTurn(projectId: string, instanceId: string) {
  return useMutation({
    mutationFn: (input: RaviControlInterruptInput) =>
      postJson<RaviControlOperationResponse>(
        `/api/console/projects/${projectId}/ravi-control/instances/${instanceId}/chat/interrupt`,
        input,
      ),
  });
}


function managedRaviIsTransitioning(value: ManagedRaviAggregate) {
  return [
    "provisioning",
    "starting",
    "stopping",
    "restarting",
    "deleting",
  ].includes(value.instance.observedState);
}
