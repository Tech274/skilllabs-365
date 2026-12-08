import { createContext, useCallback, useContext, useEffect, useRef, useState, ReactNode } from "react";
import { Session, User } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";
import { pickRole, type AppRole } from "@/lib/auth-redirect";

export type { AppRole };

interface AuthContextType {
  session: Session | null;
  user: User | null;
  loading: boolean;
  role: AppRole | null;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  isInstructor: boolean;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  session: null,
  user: null,
  loading: true,
  role: null,
  isAdmin: false,
  isSuperAdmin: false,
  isInstructor: false,
  signOut: async () => {},
});

export const useAuth = () => useContext(AuthContext);

/** A hung role lookup must not leave the app on a spinner forever. */
const ROLE_LOOKUP_TIMEOUT_MS = 10_000;

/**
 * Look up the user's role. Never throws: any failure falls back to the
 * least-privileged "student" role so sign-in cannot hang on this lookup.
 * A user can hold several user_roles rows (UNIQUE is on user_id + role), so
 * all rows are read and the highest-privilege one wins; .maybeSingle() errors
 * on more than one row and silently demoted such users to "student".
 */
async function fetchRole(userId: string): Promise<AppRole> {
  try {
    const lookup = supabase.from("user_roles").select("role").eq("user_id", userId);
    const timeout = new Promise<never>((_, reject) =>
      setTimeout(() => reject(new Error("role lookup timed out")), ROLE_LOOKUP_TIMEOUT_MS),
    );
    const { data, error } = await Promise.race([lookup, timeout]);
    if (error) {
      console.error("[auth] role lookup failed, defaulting to student:", error.message);
      return "student";
    }
    return pickRole((data ?? []).map((row) => row.role));
  } catch (err) {
    console.error("[auth] role lookup failed, defaulting to student:", err);
    return "student";
  }
}

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [session, setSession] = useState<Session | null>(null);
  const [role, setRole] = useState<AppRole | null>(null);
  const [loading, setLoading] = useState(true);
  // User whose session is current / whose role has been resolved.
  const currentUserId = useRef<string | null>(null);
  const roleResolvedFor = useRef<string | null>(null);

  const loadRole = useCallback(async (userId: string) => {
    const next = await fetchRole(userId);
    if (currentUserId.current !== userId) return; // signed out or switched user meanwhile
    roleResolvedFor.current = userId;
    setRole(next);
    setLoading(false);
  }, []);

  const applySession = useCallback(
    (next: Session | null) => {
      setSession(next);
      const userId = next?.user?.id ?? null;
      currentUserId.current = userId;
      if (!userId) {
        roleResolvedFor.current = null;
        setRole(null);
        setLoading(false);
        return;
      }
      // Hold the app in `loading` until this user's role is known so guards and
      // the login page never route on a missing role. A silent refetch (token
      // refresh for the same user) does not flip `loading` back on.
      if (roleResolvedFor.current !== userId) setLoading(true);
      // Defer: supabase-js must not be called synchronously inside this callback.
      setTimeout(() => {
        void loadRole(userId);
      }, 0);
    },
    [loadRole],
  );

  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      applySession(nextSession);
    });

    supabase.auth
      .getSession()
      .then(({ data: { session: initial } }) => applySession(initial))
      .catch((err) => {
        console.error("[auth] getSession failed:", err);
        applySession(null);
      });

    return () => subscription.unsubscribe();
  }, [applySession]);

  const signOut = async () => {
    await supabase.auth.signOut();
  };

  return (
    <AuthContext.Provider value={{
      session,
      user: session?.user ?? null,
      loading,
      role,
      isAdmin: role === "admin" || role === "super_admin",
      isSuperAdmin: role === "super_admin",
      isInstructor: role === "instructor",
      signOut,
    }}>
      {children}
    </AuthContext.Provider>
  );
};
