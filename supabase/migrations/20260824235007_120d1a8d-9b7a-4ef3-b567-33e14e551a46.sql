CREATE TABLE IF NOT EXISTS public.template_seat_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id uuid NOT NULL REFERENCES public.access_templates(id) ON DELETE CASCADE,
  template_name text,
  user_id uuid,
  session_id uuid,
  provider text,
  region text,
  event_type text NOT NULL CHECK (event_type IN ('consumed','released','reset','reactivated','quota_changed','exhausted')),
  seats_delta integer NOT NULL DEFAULT 0,
  sessions_used_after integer,
  max_sessions integer,
  actor_id uuid,
  reason text,
  created_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS template_seat_events_template_idx ON public.template_seat_events (template_id, created_at DESC);

GRANT SELECT ON public.template_seat_events TO authenticated;
GRANT ALL ON public.template_seat_events TO service_role;

ALTER TABLE public.template_seat_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Admins read seat events"
  ON public.template_seat_events FOR SELECT TO authenticated
  USING (public.is_platform_admin(auth.uid()));

DROP FUNCTION IF EXISTS public.consume_template_session_quota(uuid);

CREATE OR REPLACE FUNCTION public.consume_template_session_quota(
  _template_id uuid,
  _user_id uuid DEFAULT NULL,
  _session_id uuid DEFAULT NULL,
  _region text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _tpl public.access_templates%ROWTYPE;
  _exhausted boolean := false;
BEGIN
  -- Row lock serialises concurrent launches: only one transaction at a time can
  -- evaluate and increment the seat pool, so the last seat cannot be double-spent.
  SELECT * INTO _tpl FROM public.access_templates WHERE id = _template_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  IF _tpl.max_sessions IS NOT NULL AND _tpl.sessions_used >= _tpl.max_sessions THEN
    UPDATE public.access_templates
      SET status = 'archived'::access_template_status
      WHERE id = _template_id AND status <> 'archived'::access_template_status;
    INSERT INTO public.template_seat_events (
      template_id, template_name, user_id, session_id, provider, region,
      event_type, seats_delta, sessions_used_after, max_sessions, reason)
    VALUES (_template_id, _tpl.name, _user_id, _session_id, _tpl.provider::text,
      COALESCE(_region, _tpl.region), 'exhausted', 0, _tpl.sessions_used, _tpl.max_sessions,
      'Launch blocked: seat pool exhausted');
    RETURN jsonb_build_object('ok', false, 'reason', 'quota_exhausted',
      'max_sessions', _tpl.max_sessions, 'sessions_used', _tpl.sessions_used);
  END IF;

  UPDATE public.access_templates
    SET sessions_used = sessions_used + 1
    WHERE id = _template_id
    RETURNING * INTO _tpl;

  INSERT INTO public.template_seat_events (
    template_id, template_name, user_id, session_id, provider, region,
    event_type, seats_delta, sessions_used_after, max_sessions, actor_id)
  VALUES (_template_id, _tpl.name, _user_id, _session_id, _tpl.provider::text,
    COALESCE(_region, _tpl.region), 'consumed', 1, _tpl.sessions_used, _tpl.max_sessions, _user_id);

  IF _tpl.max_sessions IS NOT NULL AND _tpl.sessions_used >= _tpl.max_sessions THEN
    _exhausted := true;
    UPDATE public.access_templates
      SET status = 'archived'::access_template_status
      WHERE id = _template_id AND status <> 'archived'::access_template_status;
    INSERT INTO public.template_seat_events (
      template_id, template_name, provider, region, event_type, seats_delta,
      sessions_used_after, max_sessions, reason)
    VALUES (_template_id, _tpl.name, _tpl.provider::text, COALESCE(_region, _tpl.region),
      'exhausted', 0, _tpl.sessions_used, _tpl.max_sessions, 'Final seat consumed; template archived');
  END IF;

  RETURN jsonb_build_object('ok', true, 'sessions_used', _tpl.sessions_used,
    'max_sessions', _tpl.max_sessions, 'exhausted', _exhausted);
END;
$$;

REVOKE ALL ON FUNCTION public.consume_template_session_quota(uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.consume_template_session_quota(uuid, uuid, uuid, text) TO service_role;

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

  RETURN jsonb_build_object('ok', true, 'sessions_used', _tpl.sessions_used, 'max_sessions', _tpl.max_sessions);
END;
$$;

REVOKE ALL ON FUNCTION public.release_template_session_quota(uuid, uuid, uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.release_template_session_quota(uuid, uuid, uuid, text) TO service_role;

CREATE OR REPLACE FUNCTION public.reactivate_template_session_pool(
  _template_id uuid,
  _max_sessions integer DEFAULT NULL,
  _target_status text DEFAULT 'published',
  _reason text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _tpl public.access_templates%ROWTYPE;
  _actor uuid := auth.uid();
BEGIN
  IF NOT public.is_platform_admin(_actor) THEN
    RAISE EXCEPTION 'Only platform admins can re-activate a template';
  END IF;
  IF _target_status NOT IN ('published','draft') THEN
    RAISE EXCEPTION 'Invalid target status';
  END IF;
  IF _max_sessions IS NOT NULL AND _max_sessions < 1 THEN
    RAISE EXCEPTION 'Total sessions must be at least 1';
  END IF;

  SELECT * INTO _tpl FROM public.access_templates WHERE id = _template_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_found');
  END IF;

  -- Seat history (sessions_used) is deliberately preserved; only the ceiling
  -- and the template status change so learners can launch again.
  IF _max_sessions IS NOT NULL AND _max_sessions <= _tpl.sessions_used THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'ceiling_too_low',
      'sessions_used', _tpl.sessions_used, 'max_sessions', _max_sessions);
  END IF;

  UPDATE public.access_templates
    SET max_sessions = COALESCE(_max_sessions, max_sessions),
        status = _target_status::access_template_status
    WHERE id = _template_id
    RETURNING * INTO _tpl;

  INSERT INTO public.template_seat_events (
    template_id, template_name, provider, region, event_type, seats_delta,
    sessions_used_after, max_sessions, actor_id, reason)
  VALUES (_template_id, _tpl.name, _tpl.provider::text, _tpl.region, 'reactivated', 0,
    _tpl.sessions_used, _tpl.max_sessions, _actor,
    COALESCE(_reason, 'Template re-activated by admin'));

  RETURN jsonb_build_object('ok', true, 'sessions_used', _tpl.sessions_used,
    'max_sessions', _tpl.max_sessions, 'status', _tpl.status);
END;
$$;

REVOKE ALL ON FUNCTION public.reactivate_template_session_pool(uuid, integer, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.reactivate_template_session_pool(uuid, integer, text, text) TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.record_template_seat_admin_event(
  _template_id uuid,
  _event_type text,
  _reason text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _tpl public.access_templates%ROWTYPE;
BEGIN
  IF NOT public.is_platform_admin(auth.uid()) THEN
    RAISE EXCEPTION 'Only platform admins can record seat events';
  END IF;
  IF _event_type NOT IN ('reset','quota_changed') THEN
    RAISE EXCEPTION 'Invalid event type';
  END IF;
  SELECT * INTO _tpl FROM public.access_templates WHERE id = _template_id;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO public.template_seat_events (
    template_id, template_name, provider, region, event_type, seats_delta,
    sessions_used_after, max_sessions, actor_id, reason)
  VALUES (_template_id, _tpl.name, _tpl.provider::text, _tpl.region, _event_type, 0,
    _tpl.sessions_used, _tpl.max_sessions, auth.uid(), _reason);
END;
$$;

REVOKE ALL ON FUNCTION public.record_template_seat_admin_event(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_template_seat_admin_event(uuid, text, text) TO authenticated, service_role;