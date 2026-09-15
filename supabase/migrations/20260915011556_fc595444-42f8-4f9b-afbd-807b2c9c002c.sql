
-- Per-user connector connection keys (server-only)
CREATE TABLE public.app_user_connections (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  connector_id text NOT NULL,
  connection_key_ciphertext text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, connector_id)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.app_user_connections TO service_role;
ALTER TABLE public.app_user_connections ENABLE ROW LEVEL SECURITY;

-- Guided lab content
CREATE TABLE public.lab_guides (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  access_template_id uuid REFERENCES public.access_templates(id) ON DELETE CASCADE,
  lab_template_id uuid REFERENCES public.lab_templates(id) ON DELETE CASCADE,
  source text NOT NULL DEFAULT 'notion',
  source_page_id text,
  source_page_url text,
  title text NOT NULL,
  objective text,
  duration_min integer,
  difficulty text,
  prerequisites jsonb NOT NULL DEFAULT '[]'::jsonb,
  validation jsonb NOT NULL DEFAULT '[]'::jsonb,
  cleanup jsonb NOT NULL DEFAULT '[]'::jsonb,
  reference_links jsonb NOT NULL DEFAULT '[]'::jsonb,
  tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  status text NOT NULL DEFAULT 'draft',
  validation_report jsonb NOT NULL DEFAULT '[]'::jsonb,
  imported_by uuid,
  imported_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT lab_guides_one_target CHECK (
    (access_template_id IS NOT NULL AND lab_template_id IS NULL)
    OR (access_template_id IS NULL AND lab_template_id IS NOT NULL)
  ),
  CONSTRAINT lab_guides_status_check CHECK (status IN ('draft','published','archived'))
);
CREATE UNIQUE INDEX lab_guides_access_template_uniq ON public.lab_guides(access_template_id) WHERE access_template_id IS NOT NULL;
CREATE UNIQUE INDEX lab_guides_lab_template_uniq ON public.lab_guides(lab_template_id) WHERE lab_template_id IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.lab_guides TO authenticated;
GRANT ALL ON public.lab_guides TO service_role;
ALTER TABLE public.lab_guides ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Staff manage lab guides" ON public.lab_guides
  FOR ALL TO authenticated
  USING (public.is_platform_admin(auth.uid()) OR public.has_role(auth.uid(), 'instructor'))
  WITH CHECK (public.is_platform_admin(auth.uid()) OR public.has_role(auth.uid(), 'instructor'));

CREATE POLICY "Entitled learners read published guides" ON public.lab_guides
  FOR SELECT TO authenticated
  USING (
    status = 'published' AND (
      (access_template_id IS NOT NULL AND public.user_can_access_template(auth.uid(), access_template_id))
      OR (lab_template_id IS NOT NULL AND public.user_can_access_lab_template(auth.uid(), lab_template_id))
    )
  );

CREATE TABLE public.lab_guide_steps (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  guide_id uuid NOT NULL REFERENCES public.lab_guides(id) ON DELETE CASCADE,
  position integer NOT NULL,
  heading text,
  body jsonb NOT NULL DEFAULT '[]'::jsonb,
  command text,
  image_path text,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (guide_id, position)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.lab_guide_steps TO authenticated;
GRANT ALL ON public.lab_guide_steps TO service_role;
ALTER TABLE public.lab_guide_steps ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Staff manage lab guide steps" ON public.lab_guide_steps
  FOR ALL TO authenticated
  USING (public.is_platform_admin(auth.uid()) OR public.has_role(auth.uid(), 'instructor'))
  WITH CHECK (public.is_platform_admin(auth.uid()) OR public.has_role(auth.uid(), 'instructor'));

CREATE POLICY "Entitled learners read published guide steps" ON public.lab_guide_steps
  FOR SELECT TO authenticated
  USING (EXISTS (
    SELECT 1 FROM public.lab_guides g
    WHERE g.id = lab_guide_steps.guide_id
      AND g.status = 'published'
      AND (
        (g.access_template_id IS NOT NULL AND public.user_can_access_template(auth.uid(), g.access_template_id))
        OR (g.lab_template_id IS NOT NULL AND public.user_can_access_lab_template(auth.uid(), g.lab_template_id))
      )
  ));

ALTER TABLE public.access_templates ADD COLUMN IF NOT EXISTS guided boolean NOT NULL DEFAULT false;
ALTER TABLE public.lab_templates ADD COLUMN IF NOT EXISTS guided boolean NOT NULL DEFAULT false;

CREATE TRIGGER update_lab_guides_updated_at BEFORE UPDATE ON public.lab_guides
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_lab_guide_steps_updated_at BEFORE UPDATE ON public.lab_guide_steps
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
CREATE TRIGGER update_app_user_connections_updated_at BEFORE UPDATE ON public.app_user_connections
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();
