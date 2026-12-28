import { organizationRoleCanAccessAllProjects, canAccessProject } from "@/server/console/project-access";
import type { MemberRole } from "@/server/console/authorization";

type MailSubject = { userId: string; organizationId: string; role: MemberRole };
type MailboxScope = { organizationId: string; projectId: string | null };

/**
 * A mailbox that belongs to a project is read by whoever can read that project. An organization mailbox (no project)
 * by the organization roles that reach every project, the same line the Console mail overview draws. Without this, an
 * organization viewer who works in project A read the mail of project B, and the organization's, through
 * `organization.mail.read`.
 */
export async function mailboxProjectReadable(subject: MailSubject, mailbox: MailboxScope): Promise<boolean> {
  if (mailbox.organizationId !== subject.organizationId) return false;
  if (organizationRoleCanAccessAllProjects(subject.role)) return true;
  if (!mailbox.projectId) return false;
  return canAccessProject(
    { user: { id: subject.userId }, organization: { id: subject.organizationId }, membership: { role: subject.role } },
    mailbox.projectId,
    "read",
  );
}

/** The same check, answered once per project for one request (a list of mailboxes reads each project once). */
export function createMailboxProjectReader(subject: MailSubject) {
  const byProject = new Map<string, Promise<boolean>>();
  return (mailbox: MailboxScope) => {
    const key = `${mailbox.organizationId}:${mailbox.projectId ?? ""}`;
    let decision = byProject.get(key);
    if (!decision) {
      decision = mailboxProjectReadable(subject, mailbox);
      byProject.set(key, decision);
    }
    return decision;
  };
}
