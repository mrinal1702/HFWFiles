import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

export async function middleware(request: NextRequest) {
  let supabaseResponse = NextResponse.next({ request });

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) {
    return supabaseResponse;
  }

  const supabase = createServerClient(url, key, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        supabaseResponse = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) => {
          supabaseResponse.cookies.set(name, value, options);
        });
      },
    },
  });

  // getClaims verifies the token locally (ES256 signing key) and refreshes an expired session,
  // without a round trip to Supabase Auth on every request.
  const { data: claimsData } = await supabase.auth.getClaims();
  const user = claimsData?.claims?.sub ? { id: claimsData.claims.sub } : null;

  const path = request.nextUrl.pathname;
  const isLiveAuctionPublic =
    /^\/live-auction\/[^/]+\/?$/.test(path) ||
    /^\/live-auction\/[^/]+\/team\/[^/]+\/?$/.test(path);
  const needsAuth =
    path === "/dashboard" ||
    path === "/archives" ||
    path === "/auction-history" ||
    path === "/quick" ||
    path.startsWith("/quick/") ||
    path === "/meme-builds" ||
    path === "/create-auction" ||
    path === "/auctions" ||
    /^\/auction-admin\/[^/]+/.test(path) ||
    path === "/live-auction" ||
    /^\/live-auction\/[^/]+\/admin/.test(path);
  // Public to logged-out guests (Project Socialize): /u/* profiles, and /auctions/<id>/* — the
  // auction layout's gate (lib/auction-access.ts) decides who may view; only seat holders can act.

  if (!user && needsAuth && !isLiveAuctionPublic) {
    const redirectUrl = request.nextUrl.clone();
    redirectUrl.pathname = "/login";
    redirectUrl.searchParams.set("next", path + request.nextUrl.search);
    return NextResponse.redirect(redirectUrl);
  }

  return supabaseResponse;
}

export const config = {
  matcher: [
    "/dashboard",
    "/archives",
    "/auction-history",
    "/quick",
    "/quick/:path*",
    "/meme-builds",
    "/create-auction",
    "/auctions",
    "/auctions/:path*",
    "/auction-admin/:path*",
    "/live-auction",
    "/live-auction/:path*",
    "/u/:path*", // session refresh only — profiles are public
  ],
};
