CREATE TABLE public.student_lab_assignment_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lab_template_id uuid NOT NULL,
  student_id uuid NOT NULL,
  action text NOT NULL,
  actor_id uuid,
  assignment_id uuid,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT ON public.student_lab_assignment_audit TO authenticated;
GRANT ALL ON public.student_lab_assignment_audit TO service_role;

ALTER TABLE public.student_lab_assignment_audit ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Admins can view assignment audit"
ON public.student_lab_assignment_audit FOR SELECT TO authenticated
USING (public.is_platform_admin(auth.uid()));

CREATE POLICY "Students can view their own assignment audit"
ON public.student_lab_assignment_audit FOR SELECT TO authenticated
USING (student_id = auth.uid());

CREATE INDEX idx_sla_audit_lab ON public.student_lab_assignment_audit (lab_template_id, created_at DESC);
CREATE INDEX idx_sla_audit_student ON public.student_lab_assignment_audit (student_id, created_at DESC);

CREATE OR REPLACE FUNCTION public.log_student_lab_assignment_audit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _action text;
  _row public.student_lab_assignments%ROWTYPE;
BEGIN
  IF TG_OP = 'INSERT' THEN
    _row := NEW;
    _action := CASE WHEN NEW.revoked_at IS NULL THEN 'assigned' ELSE 'revoked' END;
  ELSIF TG_OP = 'UPDATE' THEN
    _row := NEW;
    IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL THEN
      _action := 'assigned';
    ELSIF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
      _action := 'revoked';
    ELSE
      _action := 'updated';
    END IF;
  ELSE
    _row := OLD;
    _action := 'revoked';
  END IF;

  INSERT INTO public.student_lab_assignment_audit (lab_template_id, student_id, action, actor_id, assignment_id, detail)
  VALUES (
    _row.lab_template_id,
    _row.student_id,
    _action,
    COALESCE(auth.uid(), _row.assigned_by),
    _row.id,
    jsonb_build_object('op', TG_OP, 'revoked_at', _row.revoked_at, 'assigned_by', _row.assigned_by)
  );

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

CREATE TRIGGER trg_student_lab_assignment_audit
AFTER INSERT OR UPDATE OR DELETE ON public.student_lab_assignments
FOR EACH ROW EXECUTE FUNCTION public.log_student_lab_assignment_audit();