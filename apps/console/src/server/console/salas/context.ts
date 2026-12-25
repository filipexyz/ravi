// The authenticated caller of a Salas operation. An envelope builds it from what the server verified (the session and
// the scope it was issued for) and passes it to every service; nothing in it comes from the request body.
// See `.ravi/specs/console/salas/SPEC.md`, "Caller".

export type SalasCallerSurface = "page";

export type SalasCaller = {
  organizationId: string;
  projectId: string;
  /** The verified person. Every profile and request this caller writes is theirs, and they read only their own. */
  userId: string;
  surface: SalasCallerSurface;
  requestId: string;
  /** The Pages site and session of a `human_viewer` connector exec. */
  pageSiteId: string;
  pagesSessionId: string;
};

/** Caller for a Ravi Pages `human_viewer` connector exec: the site gives the organization and project, the session the person. */
export function salasCallerForPagesViewer(input: {
  organizationId: string;
  projectId: string;
  userId: string;
  siteId: string;
  pagesSessionId: string;
  requestId: string;
}): SalasCaller {
  return {
    organizationId: input.organizationId,
    projectId: input.projectId,
    userId: input.userId,
    surface: "page",
    requestId: input.requestId,
    pageSiteId: input.siteId,
    pagesSessionId: input.pagesSessionId,
  };
}
