import { createContext, useContext, useEffect, useState, ReactNode } from "react";
import { Session, User } from "@supabase/supabase-js";
import { supabase } from "@/integrations/supabase/client";

type AppRole = "admin" | "instructor" | "student";

interface AuthContextType {
  session: Session | null;
  user: User | null;
  loading: boolean;
  /** True until the role lookup for the current session has completed. */
  roleLoading: boolean;
  role: AppRole | null;
  isAdmin: boolean;
  isInstructor: boolean;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType>({
  session: null,
  user: null,
  loading: true,
  roleLoading: true,
  role: null,
  isAdmin: false,
  isInstructor: false,
  signOut: async () => {},
});

export const useAuth = () => useContext(AuthContext);

export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [session, setSession] = useState<Session | null>(null);
  const [role, setRole] = useState<AppRole | null>(null);
  const [loading, setLoading] = useState(true);
  // Role resolution is tracked separately so route guards never render
  // protected content while the role is still unknown.
  const [roleLoading, setRoleLoading] = useState(true);

  const fetchRole = async (userId: string) => {
    setRoleLoading(true);
    const { data } = await supabase
      .from("user_roles")
      .select("role")
      .eq("user_id", userId)
      .maybeSingle();
    // No role row => least privilege, but only once the lookup has completed.
    setRole((data?.role as AppRole) ?? "student");
    setRoleLoading(false);
  };

  useEffect(() => {
    const { data: { subscription } } = supabase.auth.onAuthStateChange(
      (_event, session) => {
        setSession(session);
        if (session?.user) {
          setRoleLoading(true);
          setTimeout(() => fetchRole(session.user.id), 0);
        } else {
          setRole(null);
          setRoleLoading(false);
          setLoading(false);
        }
      }
    );

    supabase.auth.getSession().then(({ data: { session } }) => {
      setSession(session);
      if (session?.user) {
        fetchRole(session.user.id).then(() => setLoading(false));
      } else {
        setRoleLoading(false);
        setLoading(false);
      }
    });

    return () => subscription.unsubscribe();
  }, []);

  const signOut = async () => {
    await supabase.auth.signOut();
  };

  return (
    <AuthContext.Provider value={{
      session,
      user: session?.user ?? null,
      loading,
      roleLoading: Boolean(session) && roleLoading,
      role,
      isAdmin: role === "admin",
      isInstructor: role === "instructor",
      signOut,
    }}>
      {children}
    </AuthContext.Provider>
  );
};
