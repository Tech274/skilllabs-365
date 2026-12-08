import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, render, screen, waitFor } from "@testing-library/react";
import { AuthProvider, useAuth } from "@/hooks/use-auth";

type Cb = (event: string, session: unknown) => void;

const h = vi.hoisted(() => ({
  cb: null as null | ((event: string, session: unknown) => void),
  getSession: vi.fn(),
  rolesResult: vi.fn(),
}));

vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      onAuthStateChange: (cb: Cb) => {
        h.cb = cb;
        return { data: { subscription: { unsubscribe: () => {} } } };
      },
      getSession: () => h.getSession(),
      signOut: vi.fn(),
    },
    from: () => ({ select: () => ({ eq: () => h.rolesResult() }) }),
  },
}));

const Probe = () => {
  const { loading, role, session } = useAuth();
  return <div data-testid="s">{`${loading ? "loading" : "ready"}|${role ?? "none"}|${session ? "in" : "out"}`}</div>;
};
const state = () => screen.getByTestId("s").textContent;
const session = { user: { id: "u1" } };

describe("AuthProvider", () => {
  beforeEach(() => {
    h.cb = null;
    h.getSession.mockReset();
    h.rolesResult.mockReset();
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  it("is ready and signed out when there is no session", async () => {
    h.getSession.mockResolvedValue({ data: { session: null } });
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(state()).toBe("ready|none|out"));
  });

  it("does not stay on the spinner when getSession rejects", async () => {
    h.getSession.mockRejectedValue(new Error("network"));
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(state()).toBe("ready|none|out"));
  });

  it("holds loading until the role is known after a fresh sign-in", async () => {
    h.getSession.mockResolvedValue({ data: { session: null } });
    let resolveRoles!: (v: unknown) => void;
    h.rolesResult.mockReturnValue(new Promise((r) => { resolveRoles = r; }));
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(state()).toBe("ready|none|out"));

    act(() => h.cb!("SIGNED_IN", session));
    expect(state()).toBe("loading|none|in"); // never "ready" with role=none while signed in

    await act(async () => { resolveRoles({ data: [{ role: "instructor" }], error: null }); });
    await waitFor(() => expect(state()).toBe("ready|instructor|in"));
  });

  it("picks the highest role when the user has several rows", async () => {
    h.getSession.mockResolvedValue({ data: { session } });
    h.rolesResult.mockResolvedValue({ data: [{ role: "student" }, { role: "admin" }], error: null });
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(state()).toBe("ready|admin|in"));
  });

  it("falls back to student when there is no role row", async () => {
    h.getSession.mockResolvedValue({ data: { session } });
    h.rolesResult.mockResolvedValue({ data: [], error: null });
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(state()).toBe("ready|student|in"));
  });

  it("falls back to student when the role lookup errors or throws", async () => {
    h.getSession.mockResolvedValue({ data: { session } });
    h.rolesResult.mockResolvedValue({ data: null, error: { message: "boom" } });
    const { unmount } = render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(state()).toBe("ready|student|in"));
    unmount();

    h.rolesResult.mockRejectedValue(new Error("network"));
    render(<AuthProvider><Probe /></AuthProvider>);
    await waitFor(() => expect(state()).toBe("ready|student|in"));
  });
});
