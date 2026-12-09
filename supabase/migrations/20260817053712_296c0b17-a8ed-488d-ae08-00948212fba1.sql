UPDATE public.cloud_provider_accounts
SET default_region = lower(regexp_replace(split_part(default_region, '/', 1), '[\s_-]+', '', 'g'))
WHERE default_region IS NOT NULL
  AND default_region <> lower(regexp_replace(split_part(default_region, '/', 1), '[\s_-]+', '', 'g'));