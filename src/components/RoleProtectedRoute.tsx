import { useAuth } from "@/hooks/use-auth";
import { Navigate, useLocation } from "react-router-dom";
import { loginPathFor, roleHome, type AppRole } from "@/lib/auth-redirect";

interface RoleProtectedRouteProps {
  children: React.ReactNode;
  allowedRoles: AppRole[];
}

const RoleProtectedRoute = ({ children, allowedRoles }: RoleProtectedRouteProps) => {
  const { session, loading, role } = useAuth();
  const location = useLocation();

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-background">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
      </div>
    );
  }

  if (!session) {
    return <Navigate to={loginPathFor(location.pathname, location.search)} replace />;
  }

  const effectiveAllowed =
    allowedRoles.includes("admin") && !allowedRoles.includes("super_admin")
      ? [...allowedRoles, "super_admin" as const]
      : allowedRoles;

  if (role && !effectiveAllowed.includes(role)) {
    const redirectPath = roleHome(role);
    // Roles without a dedicated dashboard (content_admin, org_*) land on /student,
    // which only lists "student". Redirecting to the page we are already on loops
    // forever, so render it instead.
    if (redirectPath === location.pathname) return <>{children}</>;
    return <Navigate to={redirectPath} replace />;
  }

  return <>{children}</>;
};

export default RoleProtectedRoute;
