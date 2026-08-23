CREATE TABLE IF NOT EXISTS public.template_access_audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL,
  template_name text,
  provider text,
  assignment_id uuid,
  assignee_type text NOT NULL,
  assignee_id uuid,
  assignee_email text,
  action text NOT NULL,
  actor_id uuid,
  actor_email text,
  azure_object_id_present boolean NOT NULL DEFAULT false,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT ON public.template_access_audit TO authenticated;
GRANT ALL ON public.template_access_audit TO service_role;

ALTER TABLE public.template_access_audit ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Admins read template access audit" ON public.template_access_audit;
CREATE POLICY "Admins read template access audit"
  ON public.template_access_audit FOR SELECT TO authenticated
  USING (public.is_platform_admin(auth.uid()));

CREATE INDEX IF NOT EXISTS idx_template_access_audit_created ON public.template_access_audit (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_template_access_audit_template ON public.template_access_audit (template_id);

-- Block Azure user assignments when the learner has no Entra object id.
CREATE OR REPLACE FUNCTION public.validate_template_assignment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _provider text;
  _oid text;
BEGIN
  SELECT provider::text INTO _provider FROM public.access_templates WHERE id = NEW.template_id;
  IF _provider = 'azure' AND NEW.assignee_type = 'user' AND NEW.revoked_at IS NULL THEN
    SELECT azure_object_id INTO _oid FROM public.profiles WHERE user_id = NEW.assignee_id;
    IF _oid IS NULL OR btrim(_oid) = '' THEN
      RAISE EXCEPTION 'AZURE_OBJECT_ID_REQUIRED: Set the learner''s Entra ID object ID before enabling Azure access.'
        USING ERRCODE = '22023';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_validate_template_assignment ON public.template_assignments;
CREATE TRIGGER trg_validate_template_assignment
  BEFORE INSERT OR UPDATE ON public.template_assignments
  FOR EACH ROW EXECUTE FUNCTION public.validate_template_assignment();

-- Audit every assignment grant / revoke.
CREATE OR REPLACE FUNCTION public.log_template_access_audit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _row public.template_assignments%ROWTYPE;
  _action text;
  _tpl RECORD;
  _assignee_email text;
  _oid text;
  _actor uuid;
  _actor_email text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    _row := OLD; _action := 'revoked';
  ELSIF TG_OP = 'INSERT' THEN
    _row := NEW; _action := CASE WHEN NEW.revoked_at IS NULL THEN 'assigned' ELSE 'revoked' END;
  ELSE
    _row := NEW;
    IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN _action := 'revoked';
    ELSIF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS NULL THEN _action := 'assigned';
    ELSE _action := 'updated';
    END IF;
  END IF;

  SELECT name, provider::text AS provider INTO _tpl FROM public.access_templates WHERE id = _row.template_id;
  SELECT email, azure_object_id INTO _assignee_email, _oid FROM public.profiles WHERE user_id = _row.assignee_id;
  _actor := COALESCE(auth.uid(), _row.granted_by);
  SELECT email INTO _actor_email FROM public.profiles WHERE user_id = _actor;

  INSERT INTO public.template_access_audit (
    template_id, template_name, provider, assignment_id, assignee_type, assignee_id,
    assignee_email, action, actor_id, actor_email, azure_object_id_present, detail
  ) VALUES (
    _row.template_id, _tpl.name, _tpl.provider, _row.id, _row.assignee_type::text, _row.assignee_id,
    _assignee_email, _action, _actor, _actor_email,
    COALESCE(btrim(_oid) <> '', false),
    jsonb_build_object('op', TG_OP, 'revoked_at', _row.revoked_at, 'granted_by', _row.granted_by)
  );

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

DROP TRIGGER IF EXISTS trg_log_template_access_audit ON public.template_assignments;
CREATE TRIGGER trg_log_template_access_audit
  AFTER INSERT OR UPDATE OR DELETE ON public.template_assignments
  FOR EACH ROW EXECUTE FUNCTION public.log_template_access_audit();