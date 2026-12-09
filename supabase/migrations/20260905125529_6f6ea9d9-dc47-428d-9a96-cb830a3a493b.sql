CREATE OR REPLACE FUNCTION public.release_template_session_quota(
  _template_id uuid,
  _user_id uuid DEFAULT NULL,
  _session_id uuid DEFAULT NULL,
  _reason text DEFAULT 'launch_failed'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _tpl public.access_templates%ROWTYPE;
  _restored boolean := false;
BEGIN
  SELECT * INTO _tpl FROM public.access_templates WHERE id = _template_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  IF _tpl.sessions_used <= 0 THEN
    RETURN jsonb_build_object('ok', true, 'sessions_used', 0, 'max_sessions', _tpl.max_sessions, 'noop', true);
  END IF;

  UPDATE public.access_templates
    SET sessions_used = GREATEST(sessions_used - 1, 0)
    WHERE id = _template_id
    RETURNING * INTO _tpl;

  INSERT INTO public.template_seat_events (
    template_id, template_name, user_id, session_id, provider, region,
    event_type, seats_delta, sessions_used_after, max_sessions, reason)
  VALUES (_template_id, _tpl.name, _user_id, _session_id, _tpl.provider::text, _tpl.region,
    'released', -1, _tpl.sessions_used, _tpl.max_sessions, _reason);

  -- The template is only auto-archived by seat exhaustion. If the refund frees a
  -- seat again, restore it to published so learners are not locked out.
  IF _tpl.status = 'archived'::access_template_status
     AND _tpl.max_sessions IS NOT NULL
     AND _tpl.sessions_used < _tpl.max_sessions
     AND EXISTS (
       SELECT 1 FROM public.template_seat_events e
       WHERE e.template_id = _template_id AND e.event_type = 'exhausted'
     ) THEN
    UPDATE public.access_templates
      SET status = 'published'::access_template_status
      WHERE id = _template_id
      RETURNING * INTO _tpl;
    _restored := true;
    INSERT INTO public.template_seat_events (
      template_id, template_name, provider, region, event_type, seats_delta,
      sessions_used_after, max_sessions, reason)
    VALUES (_template_id, _tpl.name, _tpl.provider::text, _tpl.region, 'reactivated', 0,
      _tpl.sessions_used, _tpl.max_sessions, 'Seat refunded after failed launch; template re-opened');
  END IF;

  RETURN jsonb_build_object('ok', true, 'sessions_used', _tpl.sessions_used,
    'max_sessions', _tpl.max_sessions, 'status_restored', _restored);
END;
$$;

REVOKE ALL ON FUNCTION public.release_template_session_quota(uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.release_template_session_quota(uuid, uuid, uuid, text) TO service_role;