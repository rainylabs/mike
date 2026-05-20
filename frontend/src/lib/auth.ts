import { NextRequest } from "next/server";
import { auth0 } from "@/lib/auth0";

/**
 * Resolve the current Auth0 user for a Next.js API route request.
 * Returns null if the session is missing or invalid.
 */
export async function getUserFromRequest(
  _request: NextRequest,
): Promise<{ email: string; id: string } | null> {
  try {
    const session = await auth0.getSession();
    if (!session) return null;
    const email = session.user.email ?? "";
    const id = session.user.sub ?? "";
    if (!email || !id) return null;
    return { email, id };
  } catch (error) {
    console.error("[Auth] Error resolving session:", error);
    return null;
  }
}
