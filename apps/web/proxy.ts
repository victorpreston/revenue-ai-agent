import { NextResponse, type NextRequest } from "next/server";

const encoder = new TextEncoder();

async function digest(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(value)));
}

async function safeEqual(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([digest(a), digest(b)]);
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index]! ^ right[index]!;
  return difference === 0;
}

export async function proxy(request: NextRequest) {
  const user = process.env.DASHBOARD_USER;
  const password = process.env.DASHBOARD_PASSWORD;
  if (!user || !password) {
    if (process.env.NODE_ENV === "production") {
      return new NextResponse("Set DASHBOARD_USER and DASHBOARD_PASSWORD to open the dashboard.", { status: 503 });
    }
    return NextResponse.next();
  }

  const header = request.headers.get("authorization");
  if (header?.startsWith("Basic ")) {
    let decoded = "";
    try {
      decoded = atob(header.slice(6));
    } catch {
      decoded = "";
    }
    const separator = decoded.indexOf(":");
    if (separator > 0) {
      const [userOk, passwordOk] = await Promise.all([
        safeEqual(decoded.slice(0, separator), user),
        safeEqual(decoded.slice(separator + 1), password),
      ]);
      if (userOk && passwordOk) return NextResponse.next();
    }
  }
  return new NextResponse("Authentication required", {
    status: 401,
    headers: { "WWW-Authenticate": 'Basic realm="RevAgent", charset="UTF-8"' },
  });
}

export const config = {
  matcher: ["/((?!pay$|pay/|api/public/|health$|_next/static|_next/image|favicon\\.ico|icon\\.svg|logo\\.svg).*)"],
};
