import { CloudCatalogScreen } from "@/features/cloud-agents/catalog-tab";

export default async function CloudCatalogPage({ params }: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await params;
  return <CloudCatalogScreen projectId={projectId} />;
}
