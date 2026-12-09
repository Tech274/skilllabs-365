-- 1. Access request workflow -------------------------------------------------
CREATE TABLE public.access_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requester_id uuid NOT NULL,
  resource_type text NOT NULL CHECK (resource_type IN ('vm_lab','cloud_access')),
  resource_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','cancelled')),
  reason text,
  reviewer_id uuid,
  reviewed_at timestamptz,
  review_note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE ON public.access_requests TO authenticated;
GRANT ALL ON public.access_requests TO service_role;

CREATE INDEX idx_access_requests_requester ON public.access_requests (requester_id);
CREATE INDEX idx_access_requests_status ON public.access_requests (status);
CREATE INDEX idx_access_requests_resource ON public.access_requests (resource_type, resource_id);
CREATE INDEX idx_access_requests_created_at ON public.access_requests (created_at DESC);
CREATE UNIQUE INDEX idx_access_requests_unique_pending
  ON public.access_requests (requester_id, resource_type, resource_id)
  WHERE status = 'pending';

ALTER TABLE public.access_requests ENABLE ROW LEVEL SECURITY;

CREATE TRIGGER access_requests_updated_at
BEFORE UPDATE ON public.access_requests
FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- Instructor scope helper: only VM lab requests for labs assigned to them.
CREATE OR REPLACE FUNCTION public.can_review_access_request(_user_id uuid, _resource_type text, _resource_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT public.is_platform_admin(_user_id)
     OR (
       _resource_type = 'vm_lab'
       AND EXISTS (
         SELECT 1 FROM public.lab_assignments la
         WHERE la.lab_template_id = _resource_id AND la.instructor_id = _user_id
       )
     )
$$;

CREATE POLICY "Requesters can create their own pending requests"
ON public.access_requests FOR INSERT TO authenticated
WITH CHECK (requester_id = auth.uid() AND status = 'pending');

CREATE POLICY "Requesters can read their own requests"
ON public.access_requests FOR SELECT TO authenticated
USING (requester_id = auth.uid());

CREATE POLICY "Requesters can cancel their own pending requests"
ON public.access_requests FOR UPDATE TO authenticated
USING (requester_id = auth.uid() AND status = 'pending')
WITH CHECK (requester_id = auth.uid() AND status IN ('pending','cancelled'));

CREATE POLICY "Reviewers can read requests in their scope"
ON public.access_requests FOR SELECT TO authenticated
USING (public.can_review_access_request(auth.uid(), resource_type, resource_id));

CREATE POLICY "Reviewers can update requests in their scope"
ON public.access_requests FOR UPDATE TO authenticated
USING (public.can_review_access_request(auth.uid(), resource_type, resource_id))
WITH CHECK (public.can_review_access_request(auth.uid(), resource_type, resource_id));

-- Audit every lifecycle change into the unified platform audit log.
CREATE OR REPLACE FUNCTION public.log_access_request_audit()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _action text;
  _actor uuid := COALESCE(auth.uid(), NEW.reviewer_id, NEW.requester_id);
  _actor_email text;
  _label text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    _action := 'access_request.created';
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    _action := 'access_request.' || NEW.status;
  ELSE
    RETURN NEW;
  END IF;

  SELECT email INTO _actor_email FROM public.profiles WHERE user_id = _actor;

  IF NEW.resource_type = 'vm_lab' THEN
    SELECT name INTO _label FROM public.lab_templates WHERE id = NEW.resource_id;
  ELSE
    SELECT name INTO _label FROM public.access_templates WHERE id = NEW.resource_id;
  END IF;

  INSERT INTO public.admin_audit_logs (
    actor_id, actor_email, actor_type, action, entity_type, entity_id, entity_label, outcome, changes, message
  ) VALUES (
    _actor, _actor_email, 'user', _action, 'access_request', NEW.id::text, _label,
    CASE WHEN COALESCE(NEW.status,'pending') IN ('pending','approved') THEN 'success' ELSE 'blocked' END,
    jsonb_build_object(
      'requester_id', NEW.requester_id,
      'resource_type', NEW.resource_type,
      'resource_id', NEW.resource_id,
      'status', NEW.status,
      'reason', NEW.reason,
      'review_note', NEW.review_note,
      'reviewer_id', NEW.reviewer_id
    ),
    CASE WHEN TG_OP = 'INSERT'
      THEN 'Access requested for ' || NEW.resource_type
      ELSE 'Access request ' || NEW.status
    END
  );

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_log_access_request_audit
AFTER INSERT OR UPDATE ON public.access_requests
FOR EACH ROW EXECUTE FUNCTION public.log_access_request_audit();

-- 2. GCP identity presence in the cloud access assignment audit ---------------
ALTER TABLE public.template_access_audit
  ADD COLUMN IF NOT EXISTS gcp_principal_email_present boolean NOT NULL DEFAULT false;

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
  _gcp text;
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
  SELECT email, azure_object_id, gcp_principal_email
    INTO _assignee_email, _oid, _gcp
    FROM public.profiles WHERE user_id = _row.assignee_id;
  _actor := COALESCE(auth.uid(), _row.granted_by);
  SELECT email INTO _actor_email FROM public.profiles WHERE user_id = _actor;

  INSERT INTO public.template_access_audit (
    template_id, template_name, provider, assignment_id, assignee_type, assignee_id,
    assignee_email, action, actor_id, actor_email, azure_object_id_present,
    gcp_principal_email_present, detail
  ) VALUES (
    _row.template_id, _tpl.name, _tpl.provider, _row.id, _row.assignee_type::text, _row.assignee_id,
    _assignee_email, _action, _actor, _actor_email,
    COALESCE(btrim(_oid) <> '', false),
    COALESCE(btrim(_gcp) <> '', false),
    jsonb_build_object('op', TG_OP, 'revoked_at', _row.revoked_at, 'granted_by', _row.granted_by)
  );

  RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
END;
$$;

-- 3. Publish guard honours provider account defaults --------------------------
CREATE OR REPLACE FUNCTION public.validate_access_template_publish()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  cfg jsonb;
  acct jsonb := '{}'::jsonb;
  missing text[] := '{}';
  eff text;
BEGIN
  IF NEW.status IS DISTINCT FROM 'published'::access_template_status THEN
    RETURN NEW;
  END IF;

  -- Effective config = template provider_config layered over the linked
  -- resource provider account config (or the provider default account).
  IF NEW.provider_account_id IS NOT NULL THEN
    SELECT COALESCE(config, '{}'::jsonb) INTO acct
    FROM public.cloud_provider_accounts WHERE id = NEW.provider_account_id;
  ELSE
    SELECT COALESCE(config, '{}'::jsonb) INTO acct
    FROM public.cloud_provider_accounts
    WHERE provider = NEW.provider AND is_default = true AND status = 'active'
    ORDER BY updated_at DESC LIMIT 1;
  END IF;

  cfg := COALESCE(acct, '{}'::jsonb) || COALESCE(NEW.provider_config, '{}'::jsonb);

  IF NEW.provider = 'aws'::cloud_provider THEN
    IF COALESCE(btrim(cfg->>'role_arn'), '') !~ '^arn:aws[a-z-]*:iam::[0-9]{12}:role/.+$' THEN
      missing := missing || 'role_arn';
    END IF;
  ELSIF NEW.provider = 'azure'::cloud_provider THEN
    IF COALESCE(btrim(cfg->>'subscription_id'), '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN
      missing := missing || 'subscription_id';
    END IF;
  ELSIF NEW.provider = 'gcp'::cloud_provider THEN
    IF COALESCE(btrim(cfg->>'project_id'), '') = '' THEN
      missing := missing || 'project_id';
    END IF;
    eff := COALESCE(btrim(cfg->>'lab_service_account'), '') || COALESCE(btrim(cfg->>'user_role'), '');
    IF eff = '' THEN
      missing := missing || 'gcp_access_method';
    END IF;
  END IF;

  IF array_length(missing, 1) > 0 THEN
    RAISE EXCEPTION 'TEMPLATE_PUBLISH_BLOCKED: this % template cannot be published until these binding fields are set: %',
      NEW.provider, array_to_string(missing, ', ')
      USING ERRCODE = '22023';
  END IF;

  RETURN NEW;
END;
$$;