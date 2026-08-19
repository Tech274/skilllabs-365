update public.platform_settings
set value = jsonb_build_object('public_base_url','https://guac.skillhub365.co.in/guacamole','force_https', true),
    updated_at = now()
where key = 'guacamole_gateway';