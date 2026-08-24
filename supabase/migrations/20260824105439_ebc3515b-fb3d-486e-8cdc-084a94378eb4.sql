CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;

-- 1. Trial identity provisioning audit fields ------------------------------
ALTER TABLE public.workspace_trial_identities
  ADD COLUMN IF NOT EXISTS provisioning_status text NOT NULL DEFAULT 'pending',
  ADD COLUMN IF NOT EXISTS provisioning_provider text,
  ADD COLUMN IF NOT EXISTS provisioning_detail text,
  ADD COLUMN IF NOT EXISTS provisioned_at timestamptz;

DELETE FROM public.workspace_trial_identities a
USING public.workspace_trial_identities b
WHERE a.user_id = b.user_id
  AND a.workspace_id = b.workspace_id
  AND a.ctid > b.ctid;

CREATE UNIQUE INDEX IF NOT EXISTS workspace_trial_identities_user_workspace_key
  ON public.workspace_trial_identities (user_id, workspace_id);

-- 2. Favorites -------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.workspace_favorites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL,
  workspace_id uuid NOT NULL REFERENCES public.platform_applications(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, workspace_id)
);

GRANT SELECT, INSERT, DELETE ON public.workspace_favorites TO authenticated;
GRANT ALL ON public.workspace_favorites TO service_role;

ALTER TABLE public.workspace_favorites ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users manage own workspace favorites"
  ON public.workspace_favorites FOR SELECT TO authenticated
  USING (auth.uid() = user_id);

CREATE POLICY "Users add own workspace favorites"
  ON public.workspace_favorites FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (SELECT 1 FROM public.platform_applications p WHERE p.id = workspace_id AND p.status = 'active')
  );

CREATE POLICY "Users remove own workspace favorites"
  ON public.workspace_favorites FOR DELETE TO authenticated
  USING (auth.uid() = user_id);

-- 3. Harden learner write paths -------------------------------------------
DROP POLICY IF EXISTS "Users insert own launch events" ON public.platform_application_launch_events;
CREATE POLICY "Users insert own launch events"
  ON public.platform_application_launch_events FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND (
      workspace_id IS NULL
      OR EXISTS (SELECT 1 FROM public.platform_applications p WHERE p.id = workspace_id AND p.status = 'active')
      OR public.is_platform_admin(auth.uid())
    )
  );

DROP POLICY IF EXISTS "Users create own trial identities" ON public.workspace_trial_identities;
CREATE POLICY "Users create own trial identities"
  ON public.workspace_trial_identities FOR INSERT TO authenticated
  WITH CHECK (
    auth.uid() = user_id
    AND EXISTS (SELECT 1 FROM public.platform_applications p WHERE p.id = workspace_id AND p.status = 'active')
  );

REVOKE UPDATE, DELETE ON public.platform_application_launch_events FROM authenticated;
REVOKE UPDATE, DELETE ON public.workspace_trial_identities FROM authenticated;
GRANT ALL ON public.platform_application_launch_events TO service_role;
GRANT ALL ON public.workspace_trial_identities TO service_role;

-- 4. Fuzzy, paged workspace search ----------------------------------------
CREATE INDEX IF NOT EXISTS platform_applications_name_trgm
  ON public.platform_applications USING gin (name public.gin_trgm_ops);
CREATE INDEX IF NOT EXISTS platform_applications_description_trgm
  ON public.platform_applications USING gin (description public.gin_trgm_ops);

CREATE OR REPLACE FUNCTION public.search_workspaces(
  _search text DEFAULT NULL,
  _category text DEFAULT NULL,
  _limit integer DEFAULT 24,
  _offset integer DEFAULT 0
)
RETURNS TABLE (workspace jsonb, total_count bigint)
LANGUAGE sql
STABLE
SECURITY INVOKER
SET search_path = public
AS $$
  WITH base AS (
    SELECT p.*,
      CASE
        WHEN _search IS NULL OR btrim(_search) = '' THEN 1
        ELSE GREATEST(
          similarity(p.name, _search),
          similarity(COALESCE(p.description, ''), _search) * 0.6,
          CASE WHEN p.name ILIKE '%' || _search || '%'
                 OR COALESCE(p.description,'') ILIKE '%' || _search || '%'
                 OR p.category ILIKE '%' || _search || '%'
               THEN 0.9 ELSE 0 END
        )
      END AS score
    FROM public.platform_applications p
    WHERE p.status = 'active'
      AND (_category IS NULL OR _category = '' OR _category = 'All' OR p.category = _category)
  ), matched AS (
    SELECT * FROM base
    WHERE _search IS NULL OR btrim(_search) = '' OR score >= 0.2
  )
  SELECT to_jsonb(m) - 'score', (SELECT count(*) FROM matched)
  FROM matched m
  ORDER BY m.score DESC, m.category, m.name
  LIMIT GREATEST(COALESCE(_limit, 24), 1)
  OFFSET GREATEST(COALESCE(_offset, 0), 0);
$$;

GRANT EXECUTE ON FUNCTION public.search_workspaces(text, text, integer, integer) TO authenticated;