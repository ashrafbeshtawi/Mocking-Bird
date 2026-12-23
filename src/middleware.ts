import { NextResponse } from "next/server"
import type { NextRequest } from "next/server"
import { getToken } from "next-auth/jwt"

// Public paths that don't require authentication. /media serves uploaded files to
// the platforms (unguessable ids); its file paths contain a dot, so the matcher
// below already skips them and this entry only covers malformed requests.
const PUBLIC_PATHS = ["/", "/about", "/privacy", "/terms", "/impressum", "/delete-account", "/error", "/auth", "/media"]

function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.some(
    (path) => pathname === path || pathname.startsWith(path + "/")
  )
}

export async function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl

  // Allow NextAuth API routes (critical - don't interfere with auth flow)
  if (pathname.startsWith("/api/auth")) {
    return NextResponse.next()
  }

  // MCP endpoint authenticates itself via bearer token (see api/mcp/route.ts)
  if (pathname.startsWith("/api/mcp")) {
    return NextResponse.next()
  }

  // Allow public paths
  if (isPublicPath(pathname)) {
    return NextResponse.next()
  }

  // Check for session token - Auth.js v5 uses different cookie names
  const token = await getToken({
    req: request,
    secret: process.env.NEXTAUTH_SECRET,
    cookieName: process.env.NODE_ENV === "production"
      ? "__Secure-authjs.session-token"
      : "authjs.session-token",
  })

  // Redirect to auth if not logged in
  if (!token) {
    const url = new URL("/auth", request.url)
    return NextResponse.redirect(url)
  }

  // For API routes, add user ID header
  // Check both userId (custom) and sub (default NextAuth user ID)
  const userId = token.userId || token.sub
  if (pathname.startsWith("/api/") && userId) {
    const requestHeaders = new Headers(request.headers)
    requestHeaders.set("x-user-id", String(userId))
    return NextResponse.next({
      request: { headers: requestHeaders },
    })
  }

  return NextResponse.next()
}

export const config = {
  // api/media/upload (and its one-time links below it) is excluded: Next.js buffers
  // the body of every request the middleware runs for and truncates it at 10 MB,
  // which would break video uploads. Those routes authenticate themselves.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|api/media/upload|.*\\..*).*)"],
}
