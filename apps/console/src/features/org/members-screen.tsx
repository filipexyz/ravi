"use client";

import { Link2, Lock, Mail, RotateCw, Trash2, UserPlus, Users } from "lucide-react";
import { useState } from "react";

import { ApiError } from "@/lib/api/client";
import { OPERATOR_ADDS_PEOPLE_TEXT, OPERATOR_ADDS_PEOPLE_TITLE } from "@/lib/auth/operator-adds-people";
import type { Member, OrganizationRole, SettingsData } from "@/features/console/types";
import { roleLabel, useWorkspace } from "@/features/shell/workspace";
import { Avatar, Badge, type Tone } from "@/ui/badge";
import { Button, IconButton } from "@/ui/button";
import { CopyButton } from "@/ui/copy";
import { Field, FormMessage, Input } from "@/ui/form";
import { Section } from "@/ui/layout";
import { List } from "@/ui/list";
import { Dialog } from "@/ui/overlay";
import { EmptyState, ErrorState, ListSkeleton, Notice } from "@/ui/states";
import { formatDate, RelativeTime } from "@/ui/time";
import { useToast } from "@/ui/toast";
import { inviteErrorMessage, memberErrorMessage } from "./labels";
import {
  AccessChoice,
  AccessDialog,
  accessSummary,
  defaultWholeRole,
  reachesAllProjects,
  roleForAccess,
  type Access,
} from "./member-access";
import { useOrgRoles, type OrgRole } from "./role-queries";
import { byReach, RolesSection } from "./roles-section";
import { TeamsSection } from "./teams";
import { OrgArea } from "./org-area";
import {
  type OrganizationInvite,
  useCreateInvite,
  useOrgInvites,
  useOrgSettings,
  useRemoveMember,
  useRevokeInvite,
  useUpsertMember,
} from "./queries";

export function OrgMembersScreen() {
  return (
    <OrgArea tab="members">
      <MembersBody />
    </OrgArea>
  );
}

const STATUS: Record<Member["status"], { label: string; tone: Tone }> = {
  active: { label: "Active", tone: "ok" },
  invited: { label: "Invited", tone: "info" },
  removed: { label: "Removed", tone: "neutral" },
  suspended: { label: "Suspended", tone: "warn" },
};

function MembersBody() {
  const { organization } = useWorkspace();
  const settings = useOrgSettings();
  const [adding, setAdding] = useState(false);
  const [inviting, setInviting] = useState<{
    email?: string;
    role?: OrganizationRole;
  } | null>(null);
  const roles = useOrgRoles({
    enabled: settings.data?.canManageMembers === true,
  });

  if (settings.isPending) return <ListSkeleton rows={3} />;
  if (settings.isError) {
    return <ErrorState error={settings.error} onRetry={() => void settings.refetch()} role={organization.roleLabel} />;
  }

  const data = settings.data;
  const canManage = data.canManageMembers;
  // Single-tenant OIDC: the installation's operator adds people, so neither invite links nor adding by email are offered.
  const operatorAddsPeople = data.peopleAddedByOperator === true;
  const canAddPeople = canManage && !operatorAddsPeople;
  const organizationRoles = (roles.data?.roles ?? []).filter((role) => role.scope === "organization").sort(byReach);

  return (
    <div className="space-y-10">
      {canManage && operatorAddsPeople ? (
        <Notice icon={Lock} title={OPERATOR_ADDS_PEOPLE_TITLE} tone="info">
          {OPERATOR_ADDS_PEOPLE_TEXT}
        </Notice>
      ) : null}

      <Section
        actions={
          canAddPeople ? (
            <div className="flex flex-wrap gap-2">
              <Button icon={UserPlus} onClick={() => setAdding(true)} variant="ghost">
                Add without invite
              </Button>
              <Button icon={Mail} onClick={() => setInviting({})} variant="primary">
                Invite
              </Button>
            </div>
          ) : null
        }
        description="Everyone who can sign in to this organization, and what their role lets them do."
        title={data.members.length === 1 ? "1 person" : `${data.members.length} people`}
      >
        {data.members.length ? (
          <MemberList roles={organizationRoles} settings={data} />
        ) : (
          <EmptyState
            action={
              canAddPeople ? (
                <Button icon={Mail} onClick={() => setInviting({})} variant="primary">
                  Invite
                </Button>
              ) : null
            }
            description={
              operatorAddsPeople
                ? OPERATOR_ADDS_PEOPLE_TITLE
                : "Invite people by email. They join when they open the link and sign in with that address."
            }
            icon={Users}
            title="No members yet"
          />
        )}
      </Section>

      {canManage ? <TeamsSection members={data.members} /> : null}

      {canManage ? (
        <PendingInvites
          onResend={canAddPeople ? (invite) => setInviting({ email: invite.email, role: invite.role }) : undefined}
          roles={organizationRoles}
        />
      ) : null}

      {canManage ? <RolesSection canManageRoles={data.canManageRoles} /> : null}

      <AddMemberDialog onClose={() => setAdding(false)} open={adding} roles={organizationRoles} />
      <InviteDialog
        roles={organizationRoles}
        initial={inviting}
        key={inviting ? `${inviting.email ?? ""}:${inviting.role ?? ""}` : "closed"}
        onClose={() => setInviting(null)}
      />
    </div>
  );
}

/** Owner first, then roles that reach more, then by name. */
function roleRank(role: OrgRole | undefined) {
  if (!role) return 0;
  return role.fixed ? 10_000 : role.actions.length;
}

function MemberList({ roles, settings }: { roles: OrgRole[]; settings: SettingsData }) {
  const [removing, setRemoving] = useState<Member | null>(null);
  const [accessOf, setAccessOf] = useState<string | null>(null);
  const roleByKey = new Map(roles.map((role) => [role.key, role]));
  const labelOf = (member: Member) => roleByKey.get(member.role)?.label ?? member.roleLabel ?? roleLabel(member.role);
  // The owner role is the fixed one (it holds everything); no role key is compared here.
  const ownerRoleKey = roles.find((role) => role.fixed)?.key;
  const activeOwners = ownerRoleKey
    ? settings.members.filter((member) => member.role === ownerRoleKey && member.status === "active")
    : [];
  const soleOwnerId = activeOwners.length === 1 ? activeOwners[0]?.id : undefined;
  const viewerIsSoleOwner = soleOwnerId === settings.currentUserId;

  const members = [...settings.members].sort((a, b) => {
    if (a.id === settings.currentUserId) return -1;
    if (b.id === settings.currentUserId) return 1;
    const byRole = roleRank(roleByKey.get(b.role)) - roleRank(roleByKey.get(a.role));
    return byRole || (a.name || a.email).localeCompare(b.name || b.email);
  });

  /** Why the viewer can't change this member's access, or undefined when they can. */
  const lockReasonOf = (memberId: string) => {
    const member = settings.members.find((item) => item.id === memberId);
    if (!member) return undefined;
    const memberRole = roleByKey.get(member.role);
    // Changing someone's access also takes their current role away: only for a role the viewer could give.
    // Without the role list (no right to manage members) nothing is editable anyway.
    const locked = memberRole ? !memberRole.assignable : true;
    if (locked) {
      return memberRole?.fixed
        ? "Only an owner can change an owner."
        : "Your role doesn't have everything this person's role has, so you can't change it.";
    }
    if (member.id === soleOwnerId)
      return "The organization needs at least one owner. Make someone else an owner first.";
    return undefined;
  };

  return (
    <>
      <List label="Members">
        {members.map((member) => {
          const isSelf = member.id === settings.currentUserId;
          const memberRole = roleByKey.get(member.role);
          const lockReason = lockReasonOf(member.id);
          const editable = settings.canManageMembers && roles.length > 0 && !lockReason;
          const status = STATUS[member.status];
          return (
            <li className="px-4 py-3" key={member.membershipId}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                <Avatar label={member.name || member.email} seed={member.id} />
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="truncate text-sm font-medium text-ink">{member.name || member.email}</span>
                    {isSelf ? <span className="shrink-0 text-xs text-ink-3">(you)</span> : null}
                  </div>
                  <div className="truncate text-[13px] text-ink-3">{member.email}</div>
                </div>
                <div className="hidden shrink-0 items-center gap-3 text-[13px] text-ink-3 md:flex">
                  {member.status === "active" ? (
                    <span className="inline-flex items-center gap-1.5">
                      <span aria-hidden className="size-1.5 rounded-full bg-ok" />
                      Active
                    </span>
                  ) : (
                    <Badge dot tone={status.tone}>
                      {status.label}
                    </Badge>
                  )}
                  <span>
                    Added <RelativeTime value={member.joined} />
                  </span>
                </div>
                <div className="flex w-full min-w-0 items-center justify-between gap-1 sm:w-auto">
                  {settings.canManageMembers && member.status === "active" && roles.length > 0 ? (
                    <Button
                      aria-label={`Access for ${member.name || member.email}`}
                      className="h-8 min-w-0 max-w-[260px] shrink justify-start text-[13px]"
                      onClick={() => setAccessOf(member.id)}
                      size="sm"
                      title={lockReason}
                      variant="secondary"
                    >
                      <span className="truncate">{accessSummary(member, memberRole)}</span>
                      {lockReason ? <Lock aria-hidden className="shrink-0 text-ink-3" size={12} /> : null}
                    </Button>
                  ) : (
                    <span
                      className="inline-flex h-8 items-center gap-1.5 px-3 text-[13px] text-ink-2"
                      title={lockReason}
                    >
                      {memberRole ? accessSummary(member, memberRole) : labelOf(member)}
                      {lockReason ? <Lock aria-label={lockReason} className="text-ink-3" size={12} /> : null}
                    </span>
                  )}
                  {editable ? (
                    <IconButton
                      className="text-ink-3 hover:text-err"
                      icon={Trash2}
                      label={`Remove ${member.name || member.email}`}
                      onClick={() => setRemoving(member)}
                      size="sm"
                    />
                  ) : (
                    <span aria-hidden className="w-8" />
                  )}
                </div>
              </div>
              {member.status !== "active" ? (
                <div className="mt-1 pl-10 md:hidden">
                  <Badge dot tone={status.tone}>
                    {status.label}
                  </Badge>
                </div>
              ) : null}
            </li>
          );
        })}
      </List>
      {viewerIsSoleOwner && settings.members.length > 1 ? (
        <p className="text-[13px] text-ink-3">
          You&apos;re the only owner. To change your own role or leave, make someone else an owner first.
        </p>
      ) : null}

      <AccessDialog
        currentUserId={settings.currentUserId}
        lockReason={accessOf ? lockReasonOf(accessOf) : undefined}
        member={accessOf ? (settings.members.find((member) => member.id === accessOf) ?? null) : null}
        onClose={() => setAccessOf(null)}
        roles={roles}
      />

      <RemoveMemberDialog currentUserId={settings.currentUserId} member={removing} onClose={() => setRemoving(null)} />
    </>
  );
}

function AddMemberDialog({ onClose, open, roles }: { onClose: () => void; open: boolean; roles: OrgRole[] }) {
  const toast = useToast();
  const upsert = useUpsertMember();
  const [email, setEmail] = useState("");
  const [access, setAccess] = useState<Access>("organization");
  const [wholeRole, setWholeRole] = useState<OrganizationRole>("");
  const role = roleForAccess(access, wholeRole || defaultWholeRole(roles));
  const [error, setError] = useState<string | null>(null);
  const labelOf = (key: string) => roles.find((item) => item.key === key)?.label ?? key;

  const close = () => {
    setEmail("");
    setAccess("organization");
    setWholeRole("");
    setError(null);
    upsert.reset();
    onClose();
  };

  const fieldError =
    upsert.error instanceof ApiError && upsert.error.fieldErrors?.email ? "Enter a valid email address." : error;
  const formError =
    upsert.isError && !(upsert.error instanceof ApiError && upsert.error.fieldErrors?.email)
      ? memberErrorMessage(upsert.error)
      : null;

  return (
    <Dialog
      description="They join this organization with the role you pick, without a link. Prefer Invite: it sends them straight in."
      onClose={close}
      open={open}
      title="Add without an invite"
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          const value = email.trim().toLowerCase();
          if (!value || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
            setError("Enter a valid email address.");
            return;
          }
          setError(null);
          upsert.mutate(
            { email: value, role },
            {
              onSuccess: () => {
                toast.show(`${value} can now sign in as ${labelOf(role)}.`);
                close();
              },
            },
          );
        }}
      >
        <Field error={fieldError} label="Email">
          {(props) => (
            <Input
              {...props}
              autoComplete="off"
              autoFocus
              inputMode="email"
              onChange={(event) => {
                setEmail(event.target.value);
                setError(null);
              }}
              placeholder="name@company.com"
              spellCheck={false}
              type="email"
              value={email}
            />
          )}
        </Field>
        <AccessChoice
          access={access}
          onAccess={setAccess}
          onRole={setWholeRole}
          role={wholeRole || defaultWholeRole(roles)}
          roles={roles}
          selectedProjectsHint="They see no project until you add them: open their Access after adding them."
        />
        <Notice tone="info">
          No invitation email is sent. Tell them to sign in to the Console with this address: the organization is there
          as soon as they do. If the email is already a member, their role changes instead.
        </Notice>
        {formError ? <FormMessage>{formError}</FormMessage> : null}
        <div className="flex justify-end gap-2 pt-1">
          <Button onClick={close} variant="ghost">
            Cancel
          </Button>
          <Button icon={UserPlus} loading={upsert.isPending} type="submit" variant="primary">
            Add member
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

function RemoveMemberDialog({
  currentUserId,
  member,
  onClose,
}: {
  currentUserId: string;
  member: Member | null;
  onClose: () => void;
}) {
  const toast = useToast();
  const remove = useRemoveMember();
  const isSelf = member?.id === currentUserId;
  const name = member ? member.name || member.email : "";

  const close = () => {
    remove.reset();
    onClose();
  };

  return (
    <Dialog
      description={
        member ? (
          isSelf ? (
            <>
              You lose access to this organization and all of its projects right away. Only an owner or admin can add
              you back.
            </>
          ) : (
            <>
              <span className="font-medium text-ink">{name}</span>
              {member.name && member.name !== member.email ? <> ({member.email})</> : null} loses access to this
              organization and all of its projects right away. Pages and bases they made stay. You can add them again
              later.
            </>
          )
        ) : undefined
      }
      footer={
        <>
          <Button onClick={close} variant="ghost">
            Cancel
          </Button>
          <Button
            icon={Trash2}
            loading={remove.isPending}
            onClick={() => {
              if (!member) return;
              remove.mutate(
                { userRef: member.id },
                {
                  onSuccess: () => {
                    if (isSelf) {
                      window.location.assign("/org");
                      return;
                    }
                    toast.show(`${name} was removed.`);
                    close();
                  },
                },
              );
            }}
            variant="danger"
          >
            {isSelf ? "Leave organization" : "Remove member"}
          </Button>
        </>
      }
      onClose={close}
      open={Boolean(member)}
      title={isSelf ? "Leave this organization?" : `Remove ${name}?`}
    >
      {remove.isError ? <FormMessage>{memberErrorMessage(remove.error)}</FormMessage> : null}
    </Dialog>
  );
}

function PendingInvites({ onResend, roles }: { onResend?: (invite: OrganizationInvite) => void; roles: OrgRole[] }) {
  const invites = useOrgInvites();
  const revoke = useRevokeInvite();
  const toast = useToast();
  const [revoking, setRevoking] = useState<OrganizationInvite | null>(null);
  const list = invites.data?.invites ?? [];
  if (invites.isPending || invites.isError || list.length === 0) return null;

  return (
    <Section
      description="Each link works once, for the email it was sent to, until it expires. A new link replaces the old one."
      title={list.length === 1 ? "1 pending invite" : `${list.length} pending invites`}
    >
      <List label="Pending invites">
        {list.map((invite) => (
          <li className="flex items-center gap-3 px-4 py-3" key={invite.id}>
            <span
              aria-hidden
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-full bg-sunken text-ink-3"
            >
              <Mail size={15} />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-sm font-medium text-ink">{invite.email}</div>
              <div className="truncate text-[13px] text-ink-3">
                {roles.find((role) => role.key === invite.role)?.label ?? roleLabel(invite.role)}
                {invite.invitedBy ? ` · invited by ${invite.invitedBy}` : ""} · expires{" "}
                <span title={formatDate(invite.expiresAt, true)}>
                  <RelativeTime value={invite.expiresAt} />
                </span>
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-1">
              {onResend ? (
                <Button icon={RotateCw} onClick={() => onResend(invite)} size="sm" variant="ghost">
                  New link
                </Button>
              ) : null}
              <IconButton
                className="text-ink-3 hover:text-err"
                icon={Trash2}
                label={`Cancel the invite for ${invite.email}`}
                onClick={() => setRevoking(invite)}
                size="sm"
              />
            </div>
          </li>
        ))}
      </List>

      <Dialog
        description={revoking ? `The link sent to ${revoking.email} stops working right away.` : undefined}
        footer={
          <>
            <Button onClick={() => setRevoking(null)} variant="ghost">
              Keep it
            </Button>
            <Button
              loading={revoke.isPending}
              onClick={() => {
                if (!revoking) return;
                revoke.mutate(
                  { inviteId: revoking.id },
                  {
                    onSuccess: () => {
                      toast.show(`The invite for ${revoking.email} was cancelled.`);
                      setRevoking(null);
                    },
                  },
                );
              }}
              variant="danger"
            >
              Cancel invite
            </Button>
          </>
        }
        onClose={() => {
          revoke.reset();
          setRevoking(null);
        }}
        open={Boolean(revoking)}
        title="Cancel this invite?"
      >
        {revoke.isError ? <FormMessage>{inviteErrorMessage(revoke.error)}</FormMessage> : null}
      </Dialog>
    </Section>
  );
}

function InviteDialog({
  initial,
  onClose,
  roles,
}: {
  initial: { email?: string; role?: OrganizationRole } | null;
  onClose: () => void;
  roles: OrgRole[];
}) {
  const create = useCreateInvite();
  const [email, setEmail] = useState(initial?.email ?? "");
  const initialReaches = initial?.role ? reachesAllProjects(roles.find((item) => item.key === initial.role)) : true;
  const [access, setAccess] = useState<Access>(initialReaches ? "organization" : "projects");
  const [wholeRole, setWholeRole] = useState<OrganizationRole>(initialReaches ? (initial?.role ?? "") : "");
  const role = roleForAccess(access, wholeRole || defaultWholeRole(roles));
  const [error, setError] = useState<string | null>(null);
  const created = create.data;
  const labelOf = (key: string) => roles.find((item) => item.key === key)?.label ?? key;

  const close = () => {
    create.reset();
    onClose();
  };

  const fieldError =
    create.error instanceof ApiError && create.error.fieldErrors?.email ? "Enter a valid email address." : error;
  const formError =
    create.isError && !(create.error instanceof ApiError && create.error.fieldErrors?.email)
      ? inviteErrorMessage(create.error)
      : null;

  if (created) {
    return (
      <Dialog
        description={`Send this link to ${created.invite.email}. They join as ${labelOf(created.invite.role)} when they open it and sign in with that email.`}
        footer={
          <Button onClick={close} variant="primary">
            Done
          </Button>
        }
        onClose={close}
        open={Boolean(initial)}
        title="Invite ready"
      >
        <div className="flex items-center gap-2 rounded-lg border border-line bg-sunken px-3 py-2">
          <Link2 aria-hidden className="shrink-0 text-ink-3" size={15} />
          <span className="min-w-0 flex-1 truncate font-mono text-[13px] text-ink">{created.url}</span>
          <CopyButton label="Copy link" value={created.url} variant="secondary">
            Copy link
          </CopyButton>
        </div>
        <p className="mt-3 text-[13px] text-ink-3">
          Ravi doesn&apos;t email it. The link works once and expires on {formatDate(created.invite.expiresAt, true)}.
          You can cancel it from the pending invites list.
        </p>
      </Dialog>
    );
  }

  return (
    <Dialog
      description="You get a link to send them. It works once, only for this email, for 7 days."
      onClose={close}
      open={Boolean(initial)}
      title="Invite someone"
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          const value = email.trim().toLowerCase();
          if (!value || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
            setError("Enter a valid email address.");
            return;
          }
          setError(null);
          create.mutate({ email: value, role });
        }}
      >
        <Field error={fieldError} label="Email">
          {(props) => (
            <Input
              {...props}
              autoComplete="off"
              autoFocus
              inputMode="email"
              onChange={(event) => {
                setEmail(event.target.value);
                setError(null);
              }}
              placeholder="name@company.com"
              spellCheck={false}
              type="email"
              value={email}
            />
          )}
        </Field>
        <AccessChoice
          access={access}
          onAccess={setAccess}
          onRole={setWholeRole}
          role={wholeRole || defaultWholeRole(roles)}
          roles={roles}
          selectedProjectsHint="They see no project until you add them: open their Access once they join."
        />
        {formError ? <FormMessage>{formError}</FormMessage> : null}
        <div className="flex justify-end gap-2 pt-1">
          <Button onClick={close} variant="ghost">
            Cancel
          </Button>
          <Button icon={Mail} loading={create.isPending} type="submit" variant="primary">
            Create invite link
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
