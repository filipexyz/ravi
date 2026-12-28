import { CloudSettingsScreen } from "@/features/cloud-agents/settings-tab";

export default async function CloudSettingsPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  return <CloudSettingsScreen projectId={projectId} />;
}
