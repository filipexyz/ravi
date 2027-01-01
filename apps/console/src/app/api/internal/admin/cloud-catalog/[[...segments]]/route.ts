import { handleCloudCatalogAdminHttp } from "@/server/console/cloud-agents/catalog-admin";

// Ravi operators curate the cloud agents catalog (admin token); see catalog-admin.ts.

type RouteContext = {
  params: Promise<{ segments?: string[] }>;
};

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request, context: RouteContext) {
  const { segments = [] } = await context.params;
  return handleCloudCatalogAdminHttp(request, segments);
}

export async function POST(request: Request, context: RouteContext) {
  const { segments = [] } = await context.params;
  return handleCloudCatalogAdminHttp(request, segments);
}
