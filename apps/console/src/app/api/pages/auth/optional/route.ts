// The route only binds HTTP methods; the handler lives in ./handler so tests can call it with their own
// dependencies (Next refuses route files that export anything but methods and segment config).
import { type NextRequest } from "next/server";

import { handlePagesAuthOptionalGet } from "./handler";

export const runtime = "nodejs";

export async function GET(request: NextRequest) {
  return handlePagesAuthOptionalGet(request);
}
