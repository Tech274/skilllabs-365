CREATE TABLE public.vm_access_credentials (
  vm_id uuid PRIMARY KEY REFERENCES public.virtual_machines(id) ON DELETE CASCADE,
  username text NOT NULL,
  password text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
GRANT ALL ON public.vm_access_credentials TO service_role;
ALTER TABLE public.vm_access_credentials ENABLE ROW LEVEL SECURITY;