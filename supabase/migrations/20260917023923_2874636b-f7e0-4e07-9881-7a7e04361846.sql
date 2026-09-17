-- 1. Approval workflow on manual access grants
ALTER TABLE public.manual_access_grants
  ADD COLUMN IF NOT EXISTS approval_status text NOT NULL DEFAULT 'approved',
  ADD COLUMN IF NOT EXISTS reviewed_by uuid,
  ADD COLUMN IF NOT EXISTS reviewed_at timestamptz,
  ADD COLUMN IF NOT EXISTS review_note text,
  ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'manual';

DO $$ BEGIN
  ALTER TABLE public.manual_access_grants
    ADD CONSTRAINT manual_access_grants_approval_status_chk
    CHECK (approval_status IN ('pending','approved','denied'));
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

-- 2. SkillTrack SKU -> lab template map
CREATE TABLE IF NOT EXISTS public.skilltrack_sku_map (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sku text NOT NULL,
  certification_slug text,
  lab_template_id uuid REFERENCES public.lab_templates(id) ON DELETE SET NULL,
  access_template_id uuid REFERENCES public.access_templates(id) ON DELETE SET NULL,
  label text,
  note text,
  active boolean NOT NULL DEFAULT true,
  created_by uuid,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS skilltrack_sku_map_sku_key
  ON public.skilltrack_sku_map (lower(sku));

GRANT SELECT ON public.skilltrack_sku_map TO authenticated;
GRANT INSERT, UPDATE, DELETE ON public.skilltrack_sku_map TO authenticated;
GRANT ALL ON public.skilltrack_sku_map TO service_role;

ALTER TABLE public.skilltrack_sku_map ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Signed-in users can read sku map" ON public.skilltrack_sku_map;
CREATE POLICY "Signed-in users can read sku map"
  ON public.skilltrack_sku_map FOR SELECT TO authenticated USING (true);

DROP POLICY IF EXISTS "Admins manage sku map" ON public.skilltrack_sku_map;
CREATE POLICY "Admins manage sku map"
  ON public.skilltrack_sku_map FOR ALL TO authenticated
  USING (public.is_platform_admin(auth.uid()))
  WITH CHECK (public.is_platform_admin(auth.uid()));

DROP TRIGGER IF EXISTS skilltrack_sku_map_updated_at ON public.skilltrack_sku_map;
CREATE TRIGGER skilltrack_sku_map_updated_at
  BEFORE UPDATE ON public.skilltrack_sku_map
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

-- 3. Optional desktop lab attached to a cloud access template
ALTER TABLE public.access_templates
  ADD COLUMN IF NOT EXISTS desktop_lab_template_id uuid REFERENCES public.lab_templates(id) ON DELETE SET NULL;

-- 4. Auto-grant lab access to SkillTrack arrivals at sign-up
CREATE OR REPLACE FUNCTION public.grant_skilltrack_access_on_signup()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _ev public.skilltrack_handoff_events%ROWTYPE;
BEGIN
  IF NEW.email IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT * INTO _ev
  FROM public.skilltrack_handoff_events
  WHERE lower(email) = lower(NEW.email)
  ORDER BY created_at DESC
  LIMIT 1;

  IF NOT FOUND THEN
    RETURN NEW;
  END IF;

  UPDATE public.skilltrack_handoff_events
    SET user_id = NEW.id
  WHERE lower(email) = lower(NEW.email) AND user_id IS NULL;

  IF EXISTS (SELECT 1 FROM public.manual_access_grants WHERE user_id = NEW.id AND source = 'skilltrack') THEN
    RETURN NEW;
  END IF;

  INSERT INTO public.manual_access_grants (
    user_id, certification_slug, plan_key, active, approval_status, source, note
  ) VALUES (
    NEW.id,
    NULLIF(btrim(COALESCE(_ev.cert, '')), ''),
    NULLIF(btrim(COALESCE(_ev.sku, '')), ''),
    true,
    'approved',
    'skilltrack',
    'Auto-granted from SkillTrack handoff'
      || COALESCE(' · sku ' || _ev.sku, '')
      || COALESCE(' · invoice ' || _ev.invoice, '')
  );

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS on_profile_created_skilltrack_grant ON public.profiles;
CREATE TRIGGER on_profile_created_skilltrack_grant
  AFTER INSERT ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.grant_skilltrack_access_on_signup();