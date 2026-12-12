const API_URL = process.env.API_URL ?? "http://localhost:8000";
const PASSTHROUGH_HEADERS = ["content-type", "cache-control"];

export async function forwardToApi(request: Request, path: string, options: { authenticated: boolean }): Promise<Response> {
  const incoming = new URL(request.url);
  const target = new URL(`${path}${incoming.search}`, API_URL);

  const headers = new Headers({ accept: request.headers.get("accept") ?? "application/json" });
  const contentType = request.headers.get("content-type");
  if (contentType) headers.set("content-type", contentType);
  const forwardedFor = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwardedFor) headers.set("x-forwarded-for", forwardedFor);
  if (options.authenticated) {
    const token = process.env.ADMIN_API_TOKEN;
    if (!token) return Response.json({ error: "ADMIN_API_TOKEN is not set on the web server" }, { status: 500 });
    headers.set("authorization", `Bearer ${token}`);
  }

  const hasBody = !["GET", "HEAD"].includes(request.method);
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: request.method,
      headers,
      body: hasBody ? await request.arrayBuffer() : undefined,
      signal: request.signal,
      cache: "no-store",
      redirect: "manual",
    });
  } catch {
    return Response.json({ error: "The API is unreachable" }, { status: 502 });
  }

  const responseHeaders = new Headers();
  for (const name of PASSTHROUGH_HEADERS) {
    const value = upstream.headers.get(name);
    if (value) responseHeaders.set(name, value);
  }
  if (responseHeaders.get("content-type")?.startsWith("text/event-stream")) {
    responseHeaders.set("x-accel-buffering", "no");
  }
  return new Response(upstream.body, { status: upstream.status, headers: responseHeaders });
}
