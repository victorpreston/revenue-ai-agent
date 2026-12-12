import { forwardToApi } from "@/lib/backend";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ path: string[] }> };

async function handle(request: Request, { params }: Context): Promise<Response> {
  const { path } = await params;
  if (path.some((segment) => segment === "." || segment === ".." || segment.includes("/"))) {
    return Response.json({ error: "Invalid path" }, { status: 400 });
  }
  const isPublic = path[0] === "public";
  return forwardToApi(request, `/api/${path.map(encodeURIComponent).join("/")}`, { authenticated: !isPublic });
}

export { handle as GET, handle as POST, handle as PUT, handle as DELETE };
