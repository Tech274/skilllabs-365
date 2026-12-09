CREATE TABLE public.platform_applications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  description text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT 'Other',
  icon text NOT NULL DEFAULT 'Other',
  icon_label text NOT NULL DEFAULT 'WS',
  icon_color text NOT NULL DEFAULT '#64748b',
  launch_url text NOT NULL,
  status text NOT NULL DEFAULT 'active',
  access_note text,
  workspace_email_enabled boolean NOT NULL DEFAULT false,
  trial_signup_url text,
  username_placeholder text NOT NULL DEFAULT 'Learner email / workspace username',
  password_placeholder text NOT NULL DEFAULT 'Learner password / platform password',
  login_binding_note text NOT NULL DEFAULT 'Use the generated workspace email, SSO, or admin-provisioned credentials. Bind the external workspace login back to the learner profile after signup.',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid,
  updated_by uuid
);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.platform_applications TO authenticated;
GRANT ALL ON public.platform_applications TO service_role;
ALTER TABLE public.platform_applications ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Authenticated can view active workspaces"
  ON public.platform_applications FOR SELECT TO authenticated
  USING (status = 'active' OR public.is_platform_admin(auth.uid()));
CREATE POLICY "Admins insert workspaces"
  ON public.platform_applications FOR INSERT TO authenticated
  WITH CHECK (public.is_platform_admin(auth.uid()));
CREATE POLICY "Admins update workspaces"
  ON public.platform_applications FOR UPDATE TO authenticated
  USING (public.is_platform_admin(auth.uid()))
  WITH CHECK (public.is_platform_admin(auth.uid()));
CREATE POLICY "Admins delete workspaces"
  ON public.platform_applications FOR DELETE TO authenticated
  USING (public.is_platform_admin(auth.uid()));

CREATE TRIGGER platform_applications_updated_at
  BEFORE UPDATE ON public.platform_applications
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TABLE public.platform_application_launch_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  workspace_id uuid REFERENCES public.platform_applications(id) ON DELETE SET NULL,
  workspace_name text NOT NULL,
  launch_url text NOT NULL,
  launch_type text NOT NULL DEFAULT 'direct',
  generated_email text,
  created_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT ON public.platform_application_launch_events TO authenticated;
GRANT ALL ON public.platform_application_launch_events TO service_role;
ALTER TABLE public.platform_application_launch_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users insert own launch events"
  ON public.platform_application_launch_events FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);
CREATE POLICY "Users view own launch events"
  ON public.platform_application_launch_events FOR SELECT TO authenticated
  USING (auth.uid() = user_id OR public.is_platform_admin(auth.uid()));

CREATE TABLE public.workspace_trial_identities (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  workspace_id uuid NOT NULL REFERENCES public.platform_applications(id) ON DELETE CASCADE,
  generated_email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, workspace_id)
);

GRANT SELECT, INSERT, UPDATE ON public.workspace_trial_identities TO authenticated;
GRANT ALL ON public.workspace_trial_identities TO service_role;
ALTER TABLE public.workspace_trial_identities ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users view own trial identities"
  ON public.workspace_trial_identities FOR SELECT TO authenticated
  USING (auth.uid() = user_id OR public.is_platform_admin(auth.uid()));
CREATE POLICY "Users create own trial identities"
  ON public.workspace_trial_identities FOR INSERT TO authenticated
  WITH CHECK (auth.uid() = user_id);

CREATE TRIGGER workspace_trial_identities_updated_at
  BEFORE UPDATE ON public.workspace_trial_identities
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();