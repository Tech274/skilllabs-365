ALTER TABLE public.profiles ADD COLUMN IF NOT EXISTS gcp_principal_email text;

CREATE OR REPLACE FUNCTION public.validate_access_template_publish()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
DECLARE
  cfg jsonb;
  missing text[] := '{}';
BEGIN
  IF NEW.status IS DISTINCT FROM 'published'::access_template_status THEN
    RETURN NEW;
  END IF;

  cfg := COALESCE(NEW.provider_config, '{}'::jsonb);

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
    IF COALESCE(btrim(cfg->>'lab_service_account'), '') = ''
       AND COALESCE(btrim(cfg->>'user_role'), '') = '' THEN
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

DROP TRIGGER IF EXISTS trg_validate_access_template_publish ON public.access_templates;
CREATE TRIGGER trg_validate_access_template_publish
BEFORE INSERT OR UPDATE ON public.access_templates
FOR EACH ROW EXECUTE FUNCTION public.validate_access_template_publish();

CREATE OR REPLACE FUNCTION public.guard_profile_cloud_identity()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public'
AS $$
BEGIN
  IF auth.uid() IS NULL OR public.is_platform_admin(auth.uid()) THEN
    RETURN NEW;
  END IF;
  IF NEW.azure_object_id IS DISTINCT FROM OLD.azure_object_id
     OR NEW.gcp_principal_email IS DISTINCT FROM OLD.gcp_principal_email THEN
    RAISE EXCEPTION 'CLOUD_IDENTITY_ADMIN_ONLY: only an administrator can change cloud identity fields'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_guard_profile_cloud_identity ON public.profiles;
CREATE TRIGGER trg_guard_profile_cloud_identity
BEFORE UPDATE ON public.profiles
FOR EACH ROW EXECUTE FUNCTION public.guard_profile_cloud_identity();