CREATE POLICY "Authenticated can read workspace email domain"
  ON public.platform_settings FOR SELECT TO authenticated
  USING (key = 'workspace_email_domain');