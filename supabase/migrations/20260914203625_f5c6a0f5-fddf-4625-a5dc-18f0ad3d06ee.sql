GRANT INSERT ON public.skilltrack_handoff_events TO anon;

DROP POLICY IF EXISTS "insert_handoff_events_anon" ON public.skilltrack_handoff_events;
CREATE POLICY "insert_handoff_events_anon"
  ON public.skilltrack_handoff_events FOR INSERT
  TO anon
  WITH CHECK (user_id IS NULL);