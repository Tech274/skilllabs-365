REVOKE EXECUTE ON FUNCTION public.user_can_access_workspace(uuid, uuid) FROM anon, public;
GRANT EXECUTE ON FUNCTION public.user_can_access_workspace(uuid, uuid) TO authenticated, service_role;