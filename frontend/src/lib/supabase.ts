/**
 * Auth0-backed shim that exposes the subset of the @supabase/supabase-js
 * surface the rest of the frontend uses. New code should use the Auth0
 * Next.js SDK directly instead of this shim.
 *
 * Supported surface (anything else throws):
 *   supabase.auth.getSession()                          // returns { data: { session } }
 *   supabase.auth.onAuthStateChange(cb)                 // returns { data: { subscription } }
 *   supabase.auth.signOut()                             // redirects to /auth/logout
 *   supabase.auth.signInWithPassword({ email, ... })    // redirects to /auth/login
 *   supabase.auth.signUp({ email, password })           // redirects to /auth/login?screen_hint=signup
 *   supabase.auth.getUser(token)                        // resolves to current user
 */

type SessionUser = { id: string; email: string };
type Session = {
  access_token: string;
  user: SessionUser;
};
type GetSessionResult = { data: { session: Session | null }; error: null };
type GetUserResult = { data: { user: SessionUser | null }; error: null };

type AuthChangeCallback = (
  event: "SIGNED_IN" | "SIGNED_OUT",
  session: Session | null,
) => void | Promise<void>;

const isBrowser = typeof window !== "undefined";

let cachedSession: Session | null | undefined;

async function fetchSession(): Promise<Session | null> {
  if (!isBrowser) return null;
  if (cachedSession !== undefined) return cachedSession;
  try {
    const [profile, token] = await Promise.all([
      fetch("/auth/profile", { credentials: "include", cache: "no-store" }),
      fetch("/auth/access-token", { credentials: "include", cache: "no-store" }),
    ]);
    if (!profile.ok || !token.ok) {
      cachedSession = null;
      return null;
    }
    const p = await profile.json();
    const t = await token.json();
    cachedSession = {
      access_token: t.token ?? t.access_token ?? "",
      user: { id: p.sub ?? "", email: p.email ?? "" },
    };
    return cachedSession;
  } catch {
    cachedSession = null;
    return null;
  }
}

function invalidate(): void {
  cachedSession = undefined;
}

const listeners = new Set<AuthChangeCallback>();

function notify(session: Session | null): void {
  for (const cb of listeners) {
    cb(session ? "SIGNED_IN" : "SIGNED_OUT", session);
  }
}

export const supabase = {
  auth: {
    async getSession(): Promise<GetSessionResult> {
      const session = await fetchSession();
      return { data: { session }, error: null };
    },
    async getUser(_token?: string): Promise<GetUserResult> {
      const session = await fetchSession();
      return { data: { user: session?.user ?? null }, error: null };
    },
    onAuthStateChange(cb: AuthChangeCallback): {
      data: { subscription: { unsubscribe: () => void } };
    } {
      listeners.add(cb);
      void fetchSession().then((s) => cb(s ? "SIGNED_IN" : "SIGNED_OUT", s));
      return {
        data: {
          subscription: {
            unsubscribe: () => {
              listeners.delete(cb);
            },
          },
        },
      };
    },
    async signOut(): Promise<{ error: null }> {
      invalidate();
      if (isBrowser) {
        window.location.href = "/auth/logout";
      }
      notify(null);
      return { error: null };
    },
    async signInWithPassword(_opts: {
      email: string;
      password: string;
    }): Promise<{
      data: { session: Session | null; user: SessionUser | null };
      error: { message: string } | null;
    }> {
      if (isBrowser) {
        window.location.href = `/auth/login?returnTo=${encodeURIComponent(
          window.location.pathname,
        )}`;
      }
      return {
        data: { session: null, user: null },
        error: null,
      };
    },
    async signUp(_opts: {
      email: string;
      password: string;
    }): Promise<{
      data: {
        session: Session | null;
        user: SessionUser | null;
      };
      error: { message: string } | null;
    }> {
      if (isBrowser) {
        window.location.href = `/auth/login?screen_hint=signup&returnTo=${encodeURIComponent(
          window.location.pathname,
        )}`;
      }
      return {
        data: { session: null, user: null },
        error: null,
      };
    },
  },
};
