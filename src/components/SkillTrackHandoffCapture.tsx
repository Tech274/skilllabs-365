import { useEffect, useRef } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "@/hooks/use-auth";
import {
  captureHandoffFromLocation,
  logHandoffEvent,
  readStoredHandoff,
} from "@/lib/skilltrack-handoff";
import { supabase } from "@/integrations/supabase/client";

/**
 * Captures ?handoff=&email=&sku=&cert= on first paint, stores in sessionStorage,
 * and soft-logs. Anonymous visitors with a SkillTrack handoff are sent to /login
 * (params already persisted).
 */
export function SkillTrackHandoffCapture() {
  const location = useLocation();
  const navigate = useNavigate();
  const { session, loading, role } = useAuth();
  const loggedRef = useRef<string | null>(null);

  useEffect(() => {
    const captured = captureHandoffFromLocation(location.search);
    const stored = captured || readStoredHandoff();
    if (!stored) return;

    // Log once per captured payload + auth state so a lead is one row, not one per render.
    const fingerprint = `${stored.capturedAt}|${session?.user?.id ?? "anon"}`;
    if (loggedRef.current !== fingerprint) {
      loggedRef.current = fingerprint;
      void logHandoffEvent(supabase, { ...stored, user_id: session?.user?.id ?? null });
    }

    if (loading) return;

    // Strip query from URL after capture so refreshes stay clean (storage keeps context).
    if (location.search && stored.handoff) {
      navigate({ pathname: location.pathname, search: "" }, { replace: true });
    }

    if (!session && stored.handoff === "skilltrack" && location.pathname === "/") {
      navigate("/login", { replace: true });
      return;
    }

    if (session && stored.handoff === "skilltrack" && location.pathname === "/") {
      const dest = role === "admin" ? "/" : role === "instructor" ? "/instructor" : "/student";
      if (dest !== "/") navigate(dest, { replace: true });
    }
  }, [location.search, location.pathname, session, loading, role, navigate]);

  return null;
}

export default SkillTrackHandoffCapture;
