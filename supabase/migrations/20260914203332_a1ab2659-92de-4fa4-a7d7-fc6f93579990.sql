GRANT SELECT ON public.skilltrack_handoff_events TO authenticated;
GRANT ALL ON public.skilltrack_handoff_events TO service_role;

DROP POLICY IF EXISTS "admins_read_handoff_events" ON public.skilltrack_handoff_events;
CREATE POLICY "admins_read_handoff_events"
  ON public.skilltrack_handoff_events FOR SELECT
  TO authenticated
  USING (public.is_platform_admin(auth.uid()));

CREATE INDEX IF NOT EXISTS idx_skilltrack_handoff_created_at
  ON public.skilltrack_handoff_events (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_skilltrack_handoff_email
  ON public.skilltrack_handoff_events (lower(email));