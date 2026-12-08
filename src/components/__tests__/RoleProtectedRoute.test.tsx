import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import RoleProtectedRoute from "@/components/RoleProtectedRoute";
import ProtectedRoute from "@/components/ProtectedRoute";

const auth = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => auth.value }));

const Where = () => {
  const l = useLocation();
  return <div data-testid="where">{l.pathname + l.search}</div>;
};

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/login" element={<Where />} />
        <Route path="/" element={<RoleProtectedRoute allowedRoles={["admin"]}><div>admin home</div></RoleProtectedRoute>} />
        <Route path="/instructor" element={<RoleProtectedRoute allowedRoles={["instructor"]}><div>instructor home</div></RoleProtectedRoute>} />
        <Route path="/student" element={<RoleProtectedRoute allowedRoles={["student"]}><div>student home</div></RoleProtectedRoute>} />
        <Route path="/labs/session/:id" element={<ProtectedRoute><div>lab session</div></ProtectedRoute>} />
      </Routes>
    </MemoryRouter>,
  );

describe("RoleProtectedRoute", () => {
  beforeEach(() => {
    auth.value = { session: { user: { id: "u" } }, loading: false, role: "student" };
  });

  it("sends a student away from admin pages to /student", () => {
    renderAt("/");
    expect(screen.getByText("student home")).toBeInTheDocument();
  });

  it.each(["content_admin", "org_exec", "org_manager"])(
    "does not redirect-loop for %s (no dashboard of its own)",
    (role) => {
      auth.value = { session: { user: { id: "u" } }, loading: false, role };
      renderAt("/");
      expect(screen.getByText("student home")).toBeInTheDocument();
    },
  );

  it("sends instructors to /instructor", () => {
    auth.value = { session: { user: { id: "u" } }, loading: false, role: "instructor" };
    renderAt("/student");
    expect(screen.getByText("instructor home")).toBeInTheDocument();
  });

  it("shows a spinner, not content, while the role is loading", () => {
    auth.value = { session: { user: { id: "u" } }, loading: true, role: null };
    renderAt("/");
    expect(screen.queryByText("admin home")).not.toBeInTheDocument();
  });

  it("remembers the requested page when sending signed-out users to /login", () => {
    auth.value = { session: null, loading: false, role: null };
    renderAt("/labs/session/42");
    expect(screen.getByTestId("where").textContent).toBe("/login?next=%2Flabs%2Fsession%2F42");
  });

  it("keeps a plain /login for the root page", () => {
    auth.value = { session: null, loading: false, role: null };
    renderAt("/");
    expect(screen.getByTestId("where").textContent).toBe("/login");
  });
});
