REVOKE ALL ON FUNCTION public.log_access_request_audit() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.can_review_access_request(uuid, text, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.can_review_access_request(uuid, text, uuid) TO authenticated, service_role;