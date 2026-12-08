import { describe, expect, it, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { SkillTrackHandoffCapture } from "@/components/SkillTrackHandoffCapture";

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ session: null, loading: false, role: null }),
}));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: { from: () => ({ insert: () => Promise.resolve({}) }) },
}));

const Where = () => {
  const l = useLocation();
  return <div data-testid="where">{l.pathname + l.search + l.hash}</div>;
};

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <SkillTrackHandoffCapture />
      <Routes>
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );

describe("SkillTrackHandoffCapture", () => {
  beforeEach(() => sessionStorage.clear());

  it("strips handoff params but keeps a valid ?next= and the URL fragment", () => {
    renderAt("/login?handoff=skilltrack&email=a%40b.co&next=%2Flabs%2Fsession%2F1#frag");
    expect(screen.getByTestId("where").textContent).toBe("/login?next=%2Flabs%2Fsession%2F1#frag");
  });

  it("drops an unsafe ?next=", () => {
    renderAt("/login?handoff=skilltrack&next=https%3A%2F%2Fevil.example");
    expect(screen.getByTestId("where").textContent).toBe("/login");
  });

  it("still strips plain handoff params", () => {
    renderAt("/login?handoff=skilltrack&sku=x");
    expect(screen.getByTestId("where").textContent).toBe("/login");
  });
});
