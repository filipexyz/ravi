import { MembersScreen } from "@/features/project/members-screen";

export default async function ProjectMembersPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  return <MembersScreen projectId={projectId} />;
}
