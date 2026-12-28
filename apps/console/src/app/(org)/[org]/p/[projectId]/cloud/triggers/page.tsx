import { CloudTriggersScreen } from "@/features/cloud-agents/triggers-tab";

export default async function CloudTriggersPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  return <CloudTriggersScreen projectId={projectId} />;
}
