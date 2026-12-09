CREATE TABLE public.workspace_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL REFERENCES public.platform_applications(id) ON DELETE CASCADE,
  username text NOT NULL,
  password text NOT NULL,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  regenerated_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, workspace_id)
);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.workspace_credentials TO authenticated;
GRANT ALL ON public.workspace_credentials TO service_role;

ALTER TABLE public.workspace_credentials ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users manage their own workspace credentials"
ON public.workspace_credentials FOR ALL TO authenticated
USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);

CREATE TRIGGER update_workspace_credentials_updated_at
BEFORE UPDATE ON public.workspace_credentials
FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE TABLE public.workspace_credential_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  workspace_id uuid REFERENCES public.platform_applications(id) ON DELETE SET NULL,
  workspace_name text NOT NULL,
  credential_id uuid REFERENCES public.workspace_credentials(id) ON DELETE SET NULL,
  event_type text NOT NULL CHECK (event_type IN ('issued','regenerated','copied','opened','expired')),
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT ON public.workspace_credential_events TO authenticated;
GRANT ALL ON public.workspace_credential_events TO service_role;

ALTER TABLE public.workspace_credential_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users insert their own credential events"
ON public.workspace_credential_events FOR INSERT TO authenticated
WITH CHECK (auth.uid() = user_id);

CREATE POLICY "Users read their own credential events"
ON public.workspace_credential_events FOR SELECT TO authenticated
USING (auth.uid() = user_id);

CREATE POLICY "Admins read all credential events"
ON public.workspace_credential_events FOR SELECT TO authenticated
USING (public.is_platform_admin(auth.uid()));

CREATE INDEX idx_workspace_credential_events_user_created
ON public.workspace_credential_events (user_id, created_at DESC);