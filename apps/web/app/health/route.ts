import { forwardToApi } from "@/lib/backend";

export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
  return forwardToApi(request, "/health", { authenticated: false });
}
