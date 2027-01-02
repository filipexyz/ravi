import { CloudSecretsScreen } from "@/features/cloud-agents/secrets-tab";

export default async function CloudSecretsPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  return <CloudSecretsScreen projectId={projectId} />;
}
