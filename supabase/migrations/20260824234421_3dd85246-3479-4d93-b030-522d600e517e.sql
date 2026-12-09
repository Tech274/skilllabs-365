ALTER TABLE public.access_templates
  ADD COLUMN IF NOT EXISTS max_sessions integer,
  ADD COLUMN IF NOT EXISTS sessions_used integer NOT NULL DEFAULT 0;

ALTER TABLE public.access_templates
  ADD CONSTRAINT access_templates_max_sessions_positive CHECK (max_sessions IS NULL OR max_sessions > 0);

CREATE OR REPLACE FUNCTION public.consume_template_session_quota(_template_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _tpl public.access_templates%ROWTYPE;
  _exhausted boolean := false;
BEGIN
  SELECT * INTO _tpl FROM public.access_templates WHERE id = _template_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  IF _tpl.max_sessions IS NOT NULL AND _tpl.sessions_used >= _tpl.max_sessions THEN
    UPDATE public.access_templates
      SET status = 'archived'::access_template_status
      WHERE id = _template_id AND status <> 'archived'::access_template_status;
    RETURN jsonb_build_object('ok', false, 'reason', 'quota_exhausted',
      'max_sessions', _tpl.max_sessions, 'sessions_used', _tpl.sessions_used);
  END IF;

  UPDATE public.access_templates
    SET sessions_used = sessions_used + 1
    WHERE id = _template_id
    RETURNING * INTO _tpl;

  IF _tpl.max_sessions IS NOT NULL AND _tpl.sessions_used >= _tpl.max_sessions THEN
    _exhausted := true;
    UPDATE public.access_templates
      SET status = 'archived'::access_template_status
      WHERE id = _template_id AND status <> 'archived'::access_template_status;
  END IF;

  RETURN jsonb_build_object('ok', true, 'sessions_used', _tpl.sessions_used,
    'max_sessions', _tpl.max_sessions, 'exhausted', _exhausted);
END;
$$;

REVOKE ALL ON FUNCTION public.consume_template_session_quota(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.consume_template_session_quota(uuid) TO service_role;