import { CloudCreditsScreen } from "@/features/cloud-agents/credits-tab";

export default async function CloudCreditsPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  return <CloudCreditsScreen projectId={projectId} />;
}
