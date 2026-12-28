import { createMailboxProjectReader } from "@/server/console/mail/project-scope";
import type { MailAccessController, MailServiceRepository } from "@/server/console/mail/service";
import { roleAllows } from "@/server/console/authorization";
import type { CliAuthContext } from "@/server/cli/auth";

/** Mail access of a CLI caller: organization roles, then the project of the mailbox (see `mail/project-scope.ts`). */
export function cliMailAccessController(
  auth: Pick<CliAuthContext, "user" | "organization" | "membership">,
  repository: MailServiceRepository,
): MailAccessController {
  const role = auth.membership.role;
  const canRead = roleAllows(role, "organization.mail.read");
  const canWrite = roleAllows(role, "organization.mail.write");
  const readableByProject = createMailboxProjectReader({ userId: auth.user.id, organizationId: auth.organization.id, role: auth.membership.role });

  return {
    async canManageMailbox({ actor, mailbox }) {
      return canWrite && actor.organizationId === mailbox.organizationId;
    },
    async canReadMailbox({ actor, mailbox }) {
      return (
        canRead &&
        actor.organizationId === mailbox.organizationId &&
        (await readableByProject(mailbox))
      );
    },
    async canSendFromMailbox({ actor, mailbox }) {
      return canWrite && actor.organizationId === mailbox.organizationId;
    },
    async resolveDefaultSendMailbox({ actor, projectId }) {
      if (!canWrite) return null;
      const mailboxes = await repository.listMailboxes({
        organizationId: actor.organizationId,
        projectId: projectId === undefined ? undefined : projectId,
      });
      return mailboxes.find((mailbox) => mailbox.status === "active")?.id ?? null;
    },
  };
}
