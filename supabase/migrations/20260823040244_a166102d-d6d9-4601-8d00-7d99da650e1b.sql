CREATE TABLE public.readiness_metrics (
  id uuid NOT NULL DEFAULT gen_random_uuid() PRIMARY KEY,
  bucket_minute timestamp with time zone NOT NULL,
  metric text NOT NULL,
  provider text,
  template_id uuid,
  count integer NOT NULL DEFAULT 0,
  created_at timestamp with time zone NOT NULL DEFAULT now(),
  updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX readiness_metrics_bucket_key
  ON public.readiness_metrics (bucket_minute, metric, COALESCE(provider, ''), COALESCE(template_id, '00000000-0000-0000-0000-000000000000'::uuid));
CREATE INDEX readiness_metrics_bucket_idx ON public.readiness_metrics (bucket_minute DESC);
CREATE INDEX readiness_metrics_metric_idx ON public.readiness_metrics (metric, bucket_minute DESC);

GRANT SELECT ON public.readiness_metrics TO authenticated;
GRANT ALL ON public.readiness_metrics TO service_role;

ALTER TABLE public.readiness_metrics ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Admins can view readiness metrics"
  ON public.readiness_metrics FOR SELECT TO authenticated
  USING (public.is_platform_admin(auth.uid()));

CREATE TRIGGER readiness_metrics_updated_at
  BEFORE UPDATE ON public.readiness_metrics
  FOR EACH ROW EXECUTE FUNCTION public.update_updated_at_column();

CREATE OR REPLACE FUNCTION public.record_readiness_metric(
  _metric text,
  _provider text DEFAULT NULL,
  _template_id uuid DEFAULT NULL,
  _count integer DEFAULT 1
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  _bucket timestamptz := date_trunc('minute', now());
BEGIN
  IF _metric IS NULL OR btrim(_metric) = '' THEN
    RETURN;
  END IF;

  INSERT INTO public.readiness_metrics (bucket_minute, metric, provider, template_id, count)
  VALUES (_bucket, _metric, _provider, _template_id, GREATEST(COALESCE(_count, 1), 1))
  ON CONFLICT (bucket_minute, metric, COALESCE(provider, ''), COALESCE(template_id, '00000000-0000-0000-0000-000000000000'::uuid))
  DO UPDATE SET count = public.readiness_metrics.count + EXCLUDED.count,
                updated_at = now();
END;
$$;

REVOKE ALL ON FUNCTION public.record_readiness_metric(text, text, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.record_readiness_metric(text, text, uuid, integer) TO service_role;