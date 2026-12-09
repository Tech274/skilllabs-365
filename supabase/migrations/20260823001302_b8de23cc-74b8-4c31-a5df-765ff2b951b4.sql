CREATE TABLE public.reconcile_audit_trail (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  vm_id uuid,
  lab_template_id uuid,
  entity_label text,
  provider text NOT NULL DEFAULT 'unknown',
  region text,
  step text NOT NULL,
  attempt integer NOT NULL DEFAULT 1,
  max_attempts integer NOT NULL DEFAULT 3,
  backoff_delay_ms integer,
  from_state text,
  to_state text,
  outcome text NOT NULL DEFAULT 'failed',
  error_cause text,
  error_message text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  correlation_id text,
  created_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT ON public.reconcile_audit_trail TO authenticated;
GRANT ALL ON public.reconcile_audit_trail TO service_role;

ALTER TABLE public.reconcile_audit_trail ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Platform admins can read reconcile trail"
ON public.reconcile_audit_trail FOR SELECT TO authenticated
USING (public.is_platform_admin(auth.uid()));

CREATE INDEX idx_reconcile_trail_created_at ON public.reconcile_audit_trail (created_at DESC);
CREATE INDEX idx_reconcile_trail_vm ON public.reconcile_audit_trail (vm_id, created_at DESC);

-- Immutability: the trail is append-only, even for service_role.
CREATE OR REPLACE FUNCTION public.reconcile_trail_immutable()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  RAISE EXCEPTION 'reconcile_audit_trail is append-only';
END;
$$;

CREATE TRIGGER reconcile_trail_no_update
BEFORE UPDATE OR DELETE ON public.reconcile_audit_trail
FOR EACH ROW EXECUTE FUNCTION public.reconcile_trail_immutable();