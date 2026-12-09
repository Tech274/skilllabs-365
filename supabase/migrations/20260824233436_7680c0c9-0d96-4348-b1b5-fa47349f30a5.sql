CREATE TABLE public.workspace_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id uuid NOT NULL REFERENCES public.platform_applications(id) ON DELETE CASCADE,
  user_id uuid NOT NULL,
  assigned_by uuid,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX workspace_assignments_unique ON public.workspace_assignments (workspace_id, user_id);
CREATE INDEX workspace_assignments_user_idx ON public.workspace_assignments (user_id) WHERE revoked_at IS NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.workspace_assignments TO authenticated;
GRANT ALL ON public.workspace_assignments TO service_role;

ALTER TABLE public.workspace_assignments ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Admins manage workspace assignments"
ON public.workspace_assignments FOR ALL TO authenticated
USING (public.is_platform_admin(auth.uid()))
WITH CHECK (public.is_platform_admin(auth.uid()));

CREATE POLICY "Learners view own workspace assignments"
ON public.workspace_assignments FOR SELECT TO authenticated
USING (user_id = auth.uid());

CREATE TRIGGER workspace_assignments_updated_at
BEFORE UPDATE ON public.workspace_assignments
FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE OR REPLACE FUNCTION public.user_can_access_workspace(_user_id uuid, _workspace_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.workspace_assignments wa
    WHERE wa.workspace_id = _workspace_id
      AND wa.user_id = _user_id
      AND wa.revoked_at IS NULL
  )
$$;

DROP POLICY "Authenticated can view active workspaces" ON public.platform_applications;

CREATE POLICY "Assigned learners view active workspaces"
ON public.platform_applications FOR SELECT TO authenticated
USING (
  public.is_platform_admin(auth.uid())
  OR (status = 'active' AND public.user_can_access_workspace(auth.uid(), id))
);