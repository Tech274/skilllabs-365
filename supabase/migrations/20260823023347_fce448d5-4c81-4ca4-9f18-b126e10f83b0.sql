CREATE TABLE IF NOT EXISTS public.student_lab_assignments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lab_template_id uuid NOT NULL REFERENCES public.lab_templates(id) ON DELETE CASCADE,
  student_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  assigned_by uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  assigned_at timestamptz NOT NULL DEFAULT now(),
  revoked_at timestamptz,
  CONSTRAINT student_lab_assignments_unique UNIQUE (lab_template_id, student_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.student_lab_assignments TO authenticated;
GRANT ALL ON public.student_lab_assignments TO service_role;

ALTER TABLE public.student_lab_assignments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins manage student lab assignments" ON public.student_lab_assignments;
CREATE POLICY "Admins manage student lab assignments"
  ON public.student_lab_assignments FOR ALL TO authenticated
  USING (public.is_platform_admin(auth.uid()))
  WITH CHECK (public.is_platform_admin(auth.uid()));

DROP POLICY IF EXISTS "Students view own active assignments" ON public.student_lab_assignments;
CREATE POLICY "Students view own active assignments"
  ON public.student_lab_assignments FOR SELECT TO authenticated
  USING (student_id = auth.uid() AND revoked_at IS NULL);

DROP POLICY IF EXISTS "Instructors view assignments for their labs" ON public.student_lab_assignments;
CREATE POLICY "Instructors view assignments for their labs"
  ON public.student_lab_assignments FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.lab_assignments la
    WHERE la.lab_template_id = student_lab_assignments.lab_template_id
      AND la.instructor_id = auth.uid()
  ));

CREATE INDEX IF NOT EXISTS idx_student_lab_assignments_student ON public.student_lab_assignments(student_id) WHERE revoked_at IS NULL;

CREATE OR REPLACE FUNCTION public.user_can_access_lab_template(_user_id uuid, _lab_template_id uuid)
RETURNS boolean
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _status text;
BEGIN
  IF _user_id IS NULL OR _lab_template_id IS NULL THEN
    RETURN false;
  END IF;

  IF public.is_platform_admin(_user_id) THEN
    RETURN true;
  END IF;

  SELECT status INTO _status FROM public.lab_templates WHERE id = _lab_template_id;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.lab_assignments
    WHERE lab_template_id = _lab_template_id AND instructor_id = _user_id
  ) THEN
    RETURN true;
  END IF;

  IF _status <> 'published' THEN
    RETURN false;
  END IF;

  RETURN EXISTS (
    SELECT 1 FROM public.student_lab_assignments
    WHERE lab_template_id = _lab_template_id
      AND student_id = _user_id
      AND revoked_at IS NULL
  );
END;
$$;

DROP POLICY IF EXISTS "Users can view published lab templates" ON public.lab_templates;
DROP POLICY IF EXISTS "Authenticated users can view lab templates" ON public.lab_templates;
DROP POLICY IF EXISTS "Assigned users can view lab templates" ON public.lab_templates;
CREATE POLICY "Assigned users can view lab templates"
  ON public.lab_templates FOR SELECT TO authenticated
  USING (public.user_can_access_lab_template(auth.uid(), id));