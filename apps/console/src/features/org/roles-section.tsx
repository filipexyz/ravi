"use client";

import { Lock, Pencil, Plus, Trash2 } from "lucide-react";
import { useState } from "react";

import { Badge } from "@/ui/badge";
import { Button, IconButton } from "@/ui/button";
import { Field, FormMessage, Input, Textarea } from "@/ui/form";
import { Section } from "@/ui/layout";
import { List } from "@/ui/list";
import { Dialog } from "@/ui/overlay";
import { ListSkeleton, Notice } from "@/ui/states";
import { useToast } from "@/ui/toast";
import { actionGroups, actionLabel } from "./role-actions";
import {
  confirmationOf,
  roleErrorMessage,
  roleUseText,
  useCreateRole,
  useDeleteRole,
  useOrgRoles,
  useUpdateRole,
  type OrgRole,
  type RoleChangeConfirmation,
} from "./role-queries";

type Scope = OrgRole["scope"];
type Editing = { mode: "create"; scope: Scope } | { mode: "edit"; role: OrgRole };

const SCOPE_TEXT: Record<Scope, { title: string; description: string }> = {
  organization: {
    title: "Organization roles",
    description: "Each member has one. It decides what they can do in the organization and in every project.",
  },
  project: {
    title: "Project roles",
    description: "Given per project, to people added to that project. It applies only to that project.",
  },
};

/** The organization's roles: who has each one, and (owners) create, edit and delete them. */
export function RolesSection({ canManageRoles }: { canManageRoles: boolean }) {
  const roles = useOrgRoles();
  const [editing, setEditing] = useState<Editing | null>(null);
  const [deleting, setDeleting] = useState<OrgRole | null>(null);

  if (roles.isPending) return <ListSkeleton rows={3} />;
  if (roles.isError) return null;

  return (
    <>
      {(["organization", "project"] as const).map((scope) => {
        const list = roles.data.roles.filter((role) => role.scope === scope).sort(byReach);
        return (
          <Section
            actions={
              canManageRoles ? (
                <Button icon={Plus} onClick={() => setEditing({ mode: "create", scope })} variant="ghost">
                  New role
                </Button>
              ) : null
            }
            description={SCOPE_TEXT[scope].description}
            key={scope}
            title={SCOPE_TEXT[scope].title}
          >
            <List label={SCOPE_TEXT[scope].title}>
              {list.map((role) => (
                <li className="flex items-center gap-3 px-4 py-3" key={role.id}>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="truncate text-sm font-medium text-ink">{role.label}</span>
                      {role.system ? null : <Badge tone="info">Custom</Badge>}
                      {role.fixed ? <Lock aria-label="Fixed role" className="text-ink-3" size={12} /> : null}
                    </div>
                    <div className="truncate text-[13px] text-ink-3">
                      {role.fixed ? "Can do everything, always." : role.description || summarize(role)}
                    </div>
                  </div>
                  <span className="shrink-0 text-[13px] text-ink-3">
                    {roleUseText(role)}
                  </span>
                  {canManageRoles && !role.fixed ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <IconButton
                        icon={Pencil}
                        label={`Edit ${role.label}`}
                        onClick={() => setEditing({ mode: "edit", role })}
                        size="sm"
                      />
                      {role.system ? (
                        <span aria-hidden className="w-8" />
                      ) : (
                        <IconButton
                          className="text-ink-3 hover:text-err"
                          icon={Trash2}
                          label={`Delete ${role.label}`}
                          onClick={() => setDeleting(role)}
                          size="sm"
                        />
                      )}
                    </div>
                  ) : null}
                </li>
              ))}
            </List>
          </Section>
        );
      })}

      {editing ? (
        <RoleEditorDialog
          existingKeys={
            new Set(
              roles.data.roles
                .filter((role) => role.scope === (editing.mode === "create" ? editing.scope : editing.role.scope))
                .map((role) => role.key),
            )
          }
          editing={editing}
          key={editing.mode === "edit" ? editing.role.id : `new-${editing.scope}`}
          onClose={() => setEditing(null)}
        />
      ) : null}
      <DeleteRoleDialog onClose={() => setDeleting(null)} role={deleting} />
    </>
  );
}

/** What a role covers, by area: "People and organization · Every project · Pages · opens 12 screens". */
export function summarize(role: Pick<OrgRole, "actions" | "scope">) {
  if (!role.actions.length) return "Can't do anything yet.";
  const held = new Set(role.actions);
  if (role.scope === "project") {
    return actionGroups("project")[0]!.actions
      .filter((item) => held.has(item.action))
      .map((item) => item.label)
      .join(" · ");
  }
  const groups = actionGroups("organization");
  const screens = groups.at(-1)!;
  const areas = groups
    .slice(0, -1)
    .filter((group) => group.actions.some((item) => held.has(item.action)))
    .map((group) => group.title);
  const opened = screens.actions.filter((item) => held.has(item.action)).length;
  if (opened) areas.push(opened === 1 ? "opens 1 screen" : `opens ${opened} screens`);
  return areas.join(" · ");
}

/** Strongest first: the owner role, then by how much each role holds. */
export function byReach(a: Pick<OrgRole, "fixed" | "actions" | "label">, b: Pick<OrgRole, "fixed" | "actions" | "label">) {
  if (a.fixed !== b.fixed) return a.fixed ? -1 : 1;
  return b.actions.length - a.actions.length || a.label.localeCompare(b.label);
}

/** A role key from its name: `Support team` -> `support-team`. */
export function keyFromLabel(label: string) {
  const key = label
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+$/, "")
    .slice(0, 40);
  return key || "role";
}

function RoleEditorDialog({
  editing,
  existingKeys,
  onClose,
}: {
  editing: Editing;
  existingKeys: Set<string>;
  onClose: () => void;
}) {
  const toast = useToast();
  const create = useCreateRole();
  const update = useUpdateRole();
  const role = editing.mode === "edit" ? editing.role : null;
  const scope = role?.scope ?? (editing.mode === "create" ? editing.scope : "organization");
  const [label, setLabel] = useState(role?.label ?? "");
  const [description, setDescription] = useState(role?.description ?? "");
  const [actions, setActions] = useState<Set<string>>(new Set(role?.actions ?? []));
  const [confirming, setConfirming] = useState<RoleChangeConfirmation | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pending = create.isPending || update.isPending;

  const toggle = (action: string, on: boolean) =>
    setActions((current) => {
      const next = new Set(current);
      if (on) next.add(action);
      else next.delete(action);
      return next;
    });

  const save = (confirm?: { gained: string[]; lost: string[] }) => {
    setError(null);
    const name = label.trim();
    if (!name) {
      setError("Give the role a name.");
      return;
    }
    const list = [...actions].sort();
    if (role) {
      update.mutate(
        {
          roleId: role.id,
          expectedVersion: role.version,
          label: name,
          description: description.trim(),
          actions: list,
          confirm,
        },
        {
          onError: (err) => {
            const needed = confirmationOf(err);
            if (needed) setConfirming(needed);
            else setError(roleErrorMessage(err));
          },
          onSuccess: () => {
            toast.show(`${name} saved.`);
            onClose();
          },
        },
      );
      return;
    }
    let key = keyFromLabel(name);
    for (let n = 2; existingKeys.has(key); n++) key = `${keyFromLabel(name).slice(0, 36)}-${n}`;
    create.mutate(
      {
        scope,
        key,
        label: name,
        description: description.trim(),
        actions: list,
      },
      {
        onError: (err) => setError(roleErrorMessage(err)),
        onSuccess: () => {
          toast.show(`${name} created. Give it to people in the members list.`);
          onClose();
        },
      },
    );
  };

  if (confirming) {
    return (
      <Dialog
        description={
          confirming.members === 0
            ? "Nobody has this role yet."
            : `${confirming.members === 1 ? "1 person has" : `${confirming.members} people have`} this role. The change applies to them right away.`
        }
        footer={
          <>
            <Button onClick={() => setConfirming(null)} variant="ghost">
              Back
            </Button>
            <Button
              loading={pending}
              onClick={() => save({ gained: confirming.gained, lost: confirming.lost })}
              variant="primary"
            >
              Save the change
            </Button>
          </>
        }
        onClose={onClose}
        open
        title={`Change what ${label.trim() || "this role"} can do?`}
      >
        <div className="space-y-3 text-sm">
          {confirming.gained.length ? (
            <div>
              <p className="font-medium text-ink">They will be able to</p>
              <ul className="mt-1 list-disc pl-5 text-ink-2">
                {confirming.gained.map((action) => (
                  <li key={action}>{actionLabel(action, scope)}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {confirming.lost.length ? (
            <div>
              <p className="font-medium text-ink">They will no longer be able to</p>
              <ul className="mt-1 list-disc pl-5 text-ink-2">
                {confirming.lost.map((action) => (
                  <li key={action}>{actionLabel(action, scope)}</li>
                ))}
              </ul>
            </div>
          ) : null}
          {error ? <FormMessage>{error}</FormMessage> : null}
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      className="max-w-2xl"
      description={
        scope === "project"
          ? "A project role applies only to the projects someone is added to with it."
          : "An organization role applies to the whole organization, and its project permissions to every project."
      }
      footer={
        <>
          <Button onClick={onClose} variant="ghost">
            Cancel
          </Button>
          <Button loading={pending} onClick={() => save()} variant="primary">
            {role ? "Save" : "Create role"}
          </Button>
        </>
      }
      onClose={onClose}
      open
      title={role ? `Edit ${role.label}` : scope === "project" ? "New project role" : "New organization role"}
    >
      <div className="max-h-[60vh] space-y-4 overflow-y-auto pr-1">
        <Field label="Name">
          {(props) => (
            <Input
              {...props}
              autoFocus
              maxLength={80}
              onChange={(event) => setLabel(event.target.value)}
              placeholder="Support"
              value={label}
            />
          )}
        </Field>
        <Field label="What it's for" optional>
          {(props) => (
            <Textarea
              {...props}
              maxLength={500}
              onChange={(event) => setDescription(event.target.value)}
              rows={2}
              value={description}
            />
          )}
        </Field>
        {actionGroups(scope).map((group) => {
          const all = group.actions.every((item) => actions.has(item.action));
          return (
            <fieldset className="space-y-1.5" key={group.title}>
              <div className="flex items-center justify-between">
                <legend className="text-sm font-medium text-ink">{group.title}</legend>
                <button
                  className="text-[13px] text-ink-3 hover:text-ink"
                  onClick={() => group.actions.forEach((item) => toggle(item.action, !all))}
                  type="button"
                >
                  {all ? "Clear" : "Select all"}
                </button>
              </div>
              <div className="grid gap-1.5 sm:grid-cols-2">
                {group.actions.map((item) => (
                  <label className="flex items-start gap-2 text-sm text-ink-2" key={item.action}>
                    <input
                      checked={actions.has(item.action)}
                      className="mt-0.5 size-4 shrink-0 accent-[var(--rv-ink)]"
                      disabled={pending}
                      onChange={(event) => toggle(item.action, event.target.checked)}
                      type="checkbox"
                    />
                    {item.label}
                  </label>
                ))}
              </div>
            </fieldset>
          );
        })}
        {role && role.members > 0 ? (
          <Notice tone="info">
            {role.members === 1 ? "1 person has" : `${role.members} people have`} this role. You&apos;ll see what changes for
            them before it&apos;s saved.
          </Notice>
        ) : null}
        {error ? <FormMessage>{error}</FormMessage> : null}
      </div>
    </Dialog>
  );
}

function DeleteRoleDialog({ onClose, role }: { onClose: () => void; role: OrgRole | null }) {
  const toast = useToast();
  const remove = useDeleteRole();
  const close = () => {
    remove.reset();
    onClose();
  };
  return (
    <Dialog
      description={
        role
          ? role.members > 0
            ? `${role.members === 1 ? "1 person has" : `${role.members} people have`} this role. Move them to another role first.`
            : "Nobody has this role. Deleting it can't be undone."
          : undefined
      }
      footer={
        <>
          <Button onClick={close} variant="ghost">
            Cancel
          </Button>
          <Button
            disabled={!role || role.members > 0}
            icon={Trash2}
            loading={remove.isPending}
            onClick={() => {
              if (!role) return;
              remove.mutate(
                { roleId: role.id, expectedVersion: role.version },
                {
                  onSuccess: () => {
                    toast.show(`${role.label} was deleted.`);
                    close();
                  },
                },
              );
            }}
            variant="danger"
          >
            Delete role
          </Button>
        </>
      }
      onClose={close}
      open={Boolean(role)}
      title={role ? `Delete ${role.label}?` : "Delete role"}
    >
      {remove.isError ? <FormMessage>{roleErrorMessage(remove.error)}</FormMessage> : null}
    </Dialog>
  );
}
