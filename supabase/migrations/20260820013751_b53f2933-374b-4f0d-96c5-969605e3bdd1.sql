ALTER TABLE public.virtual_machines
  ADD COLUMN IF NOT EXISTS provider text NOT NULL DEFAULT 'azure',
  ADD COLUMN IF NOT EXISTS public_ip text,
  ADD COLUMN IF NOT EXISTS resource_tags jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS hourly_rate numeric,
  ADD COLUMN IF NOT EXISTS cost_currency text NOT NULL DEFAULT 'USD',
  ADD COLUMN IF NOT EXISTS network_info jsonb NOT NULL DEFAULT '{}'::jsonb;

CREATE INDEX IF NOT EXISTS virtual_machines_provider_idx ON public.virtual_machines (provider);