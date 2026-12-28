// The route only binds HTTP methods; the handler lives in ./handler so tests can call it with their own
// dependencies (Next refuses route files that export anything but methods and segment config).
import { type NextRequest } from "next/server";

import { handleCredentialSubmit } from "./handler";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  return handleCredentialSubmit(request);
}
