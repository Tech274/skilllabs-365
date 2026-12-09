-- Harden student access to cloud access templates and session resources.

-- 1) Owners may only keep updating a session while they are still entitled to
--    the template, and may never re-point it at another user or template.
DROP POLICY IF EXISTS sessions_owner_or_admin_update ON public.access_sessions;
CREATE POLICY sessions_owner_or_admin_update ON public.access_sessions
FOR UPDATE TO authenticated
USING (
  public.is_platform_admin(auth.uid())
  OR (user_id = auth.uid() AND public.user_can_access_template(auth.uid(), template_id))
)
WITH CHECK (
  public.is_platform_admin(auth.uid())
  OR (user_id = auth.uid() AND public.user_can_access_template(auth.uid(), template_id))
);

CREATE OR REPLACE FUNCTION public.guard_access_session_owner_update()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF public.is_platform_admin(auth.uid()) OR auth.uid() IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.user_id IS DISTINCT FROM OLD.user_id
     OR NEW.template_id IS DISTINCT FROM OLD.template_id THEN
    RAISE EXCEPTION 'SESSION_REASSIGNMENT_FORBIDDEN';
  END IF;
  -- Learners cannot extend their own session or resurrect a dead one.
  IF NEW.expires_at IS DISTINCT FROM OLD.expires_at THEN
    RAISE EXCEPTION 'SESSION_EXTENSION_FORBIDDEN';
  END IF;
  IF OLD.status IN ('expired','revoked','completed','failed')
     AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'SESSION_ALREADY_TERMINAL';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_access_session_owner_update ON public.access_sessions;
CREATE TRIGGER trg_guard_access_session_owner_update
BEFORE UPDATE ON public.access_sessions
FOR EACH ROW EXECUTE FUNCTION public.guard_access_session_owner_update();

-- 2) Session events may only be written for a session the caller still owns
--    AND is still entitled to.
DROP POLICY IF EXISTS session_events_owner_or_admin_insert ON public.access_session_events;
CREATE POLICY session_events_owner_or_admin_insert ON public.access_session_events
FOR INSERT TO authenticated
WITH CHECK (
  public.is_platform_admin(auth.uid())
  OR EXISTS (
    SELECT 1 FROM public.access_sessions s
    WHERE s.id = session_id
      AND s.user_id = auth.uid()
      AND public.user_can_access_template(auth.uid(), s.template_id)
  )
);

-- 3) Batches are only visible through an entitled template.
DROP POLICY IF EXISTS batches_select_entitled ON public.template_batches;
CREATE POLICY batches_select_entitled ON public.template_batches
FOR SELECT TO authenticated
USING (public.user_can_access_template(auth.uid(), template_id));

DROP POLICY IF EXISTS ws_batches_select_entitled ON public.template_workspace_batches;
CREATE POLICY ws_batches_select_entitled ON public.template_workspace_batches
FOR SELECT TO authenticated
USING (public.user_can_access_template(auth.uid(), template_id));

-- 4) A learner may read their own entitlement rows (needed by the UI) but only
--    admins can create or change them.
DROP POLICY IF EXISTS assignments_self_select ON public.template_assignments;
CREATE POLICY assignments_self_select ON public.template_assignments
FOR SELECT TO authenticated
USING (
  public.is_platform_admin(auth.uid())
  OR (assignee_type = 'user' AND assignee_id = auth.uid())
);