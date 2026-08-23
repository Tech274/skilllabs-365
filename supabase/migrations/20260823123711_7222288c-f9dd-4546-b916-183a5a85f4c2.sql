CREATE TABLE public.lab_template_bindings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  lab_template_id uuid NOT NULL REFERENCES public.lab_templates(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('azure','aws','gcp')),
  provider_account_id uuid NULL REFERENCES public.cloud_provider_accounts(id) ON DELETE SET NULL,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','ready','blocked','archived')),
  last_checked_at timestamptz,
  blockers jsonb NOT NULL DEFAULT '[]'::jsonb,
  warnings jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_by uuid,
  updated_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lab_template_bindings_config_object CHECK (jsonb_typeof(config) = 'object'),
  CONSTRAINT lab_template_bindings_blockers_array CHECK (jsonb_typeof(blockers) = 'array'),
  CONSTRAINT lab_template_bindings_warnings_array CHECK (jsonb_typeof(warnings) = 'array')
);

CREATE UNIQUE INDEX lab_template_bindings_active_uniq
  ON public.lab_template_bindings (lab_template_id, provider)
  WHERE status <> 'archived';
CREATE INDEX lab_template_bindings_template_idx ON public.lab_template_bindings (lab_template_id);
CREATE INDEX lab_template_bindings_provider_idx ON public.lab_template_bindings (provider);
CREATE INDEX lab_template_bindings_account_idx ON public.lab_template_bindings (provider_account_id);
CREATE INDEX lab_template_bindings_status_idx ON public.lab_template_bindings (status);
CREATE INDEX lab_template_bindings_checked_idx ON public.lab_template_bindings (last_checked_at DESC);
CREATE INDEX lab_template_bindings_created_idx ON public.lab_template_bindings (created_at DESC);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.lab_template_bindings TO authenticated;
GRANT ALL ON public.lab_template_bindings TO service_role;

ALTER TABLE public.lab_template_bindings ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Admins manage all vm lab bindings"
  ON public.lab_template_bindings FOR ALL TO authenticated
  USING (public.is_platform_admin(auth.uid()))
  WITH CHECK (public.is_platform_admin(auth.uid()));

CREATE POLICY "Instructors read assigned vm lab bindings"
  ON public.lab_template_bindings FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.lab_assignments la
    WHERE la.lab_template_id = lab_template_bindings.lab_template_id
      AND la.instructor_id = auth.uid()
  ));

CREATE POLICY "Instructors update draft bindings for assigned labs"
  ON public.lab_template_bindings FOR UPDATE TO authenticated
  USING (
    status = 'draft' AND EXISTS (
      SELECT 1 FROM public.lab_assignments la
      WHERE la.lab_template_id = lab_template_bindings.lab_template_id
        AND la.instructor_id = auth.uid()
    )
  )
  WITH CHECK (
    status IN ('draft','blocked','ready') AND EXISTS (
      SELECT 1 FROM public.lab_assignments la
      WHERE la.lab_template_id = lab_template_bindings.lab_template_id
        AND la.instructor_id = auth.uid()
    )
  );

CREATE TRIGGER lab_template_bindings_updated_at
  BEFORE UPDATE ON public.lab_template_bindings
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE OR REPLACE FUNCTION public.log_lab_template_binding_audit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  _actor uuid := COALESCE(auth.uid(), NEW.updated_by, NEW.created_by);
  _actor_email text;
  _label text;
  _action text;
  _changes jsonb;
BEGIN
  SELECT email INTO _actor_email FROM public.profiles WHERE user_id = _actor;
  SELECT name INTO _label FROM public.lab_templates WHERE id = NEW.lab_template_id;

  IF TG_OP = 'INSERT' THEN
    _action := 'vm_lab.binding_created';
    _changes := jsonb_build_object('provider', NEW.provider, 'status', NEW.status,
      'provider_account_id', NEW.provider_account_id, 'config_keys', (SELECT COALESCE(jsonb_agg(k), '[]'::jsonb) FROM jsonb_object_keys(NEW.config) k));
  ELSIF NEW.status = 'archived' AND OLD.status IS DISTINCT FROM 'archived' THEN
    _action := 'vm_lab.binding_archived';
    _changes := jsonb_build_object('provider', NEW.provider, 'previous_status', OLD.status);
  ELSIF NEW.config IS DISTINCT FROM OLD.config OR NEW.provider_account_id IS DISTINCT FROM OLD.provider_account_id THEN
    _action := 'vm_lab.binding_updated';
    _changes := jsonb_build_object('provider', NEW.provider, 'status', NEW.status,
      'provider_account_id', NEW.provider_account_id,
      'changed_fields', (
        SELECT COALESCE(jsonb_agg(k), '[]'::jsonb) FROM jsonb_object_keys(NEW.config || OLD.config) k
        WHERE NEW.config -> k IS DISTINCT FROM OLD.config -> k
      ));
  ELSIF NEW.status IS DISTINCT FROM OLD.status OR NEW.blockers IS DISTINCT FROM OLD.blockers THEN
    _action := 'vm_lab.binding_readiness_changed';
    _changes := jsonb_build_object('provider', NEW.provider, 'from', OLD.status, 'to', NEW.status,
      'blockers', NEW.blockers, 'warnings', NEW.warnings);
  ELSE
    RETURN NEW;
  END IF;

  INSERT INTO public.admin_audit_logs (
    actor_id, actor_email, actor_type, action, entity_type, entity_id, entity_label, outcome, changes, message
  ) VALUES (
    _actor, _actor_email, CASE WHEN _actor IS NULL THEN 'system' ELSE 'user' END,
    _action, 'lab_template_binding', NEW.id::text, _label,
    CASE WHEN NEW.status = 'blocked' THEN 'blocked' ELSE 'success' END,
    _changes,
    'VM lab binding ' || NEW.provider || ' for ' || COALESCE(_label, NEW.lab_template_id::text)
  );

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_log_lab_template_binding_audit
  AFTER INSERT OR UPDATE ON public.lab_template_bindings
  FOR EACH ROW EXECUTE FUNCTION public.log_lab_template_binding_audit();