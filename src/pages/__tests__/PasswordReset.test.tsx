import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import ForgotPassword from "@/pages/ForgotPassword";
import ResetPassword from "@/pages/ResetPassword";
import Login from "@/pages/Login";

const h = vi.hoisted(() => ({
  auth: {} as Record<string, unknown>,
  authCb: null as null | ((event: string) => void),
  resetPasswordForEmail: vi.fn(),
  updateUser: vi.fn(),
  signInWithPassword: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
}));

vi.mock("@/hooks/use-auth", () => ({ useAuth: () => h.auth }));
vi.mock("sonner", () => ({ toast: { error: h.toastError, success: h.toastSuccess } }));
vi.mock("@/integrations/supabase/client", () => ({
  supabase: {
    auth: {
      resetPasswordForEmail: (...a: unknown[]) => h.resetPasswordForEmail(...a),
      updateUser: (...a: unknown[]) => h.updateUser(...a),
      signInWithPassword: (...a: unknown[]) => h.signInWithPassword(...a),
      onAuthStateChange: (cb: (event: string) => void) => {
        h.authCb = cb;
        return { data: { subscription: { unsubscribe: () => {} } } };
      },
    },
  },
}));

const Where = () => <div data-testid="where">{useLocation().pathname}</div>;

const renderAt = (path: string) =>
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/login" element={<Login />} />
        <Route path="/forgot-password" element={<ForgotPassword />} />
        <Route path="/reset-password" element={<ResetPassword />} />
        <Route path="/student" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );

const signedOut = { session: null, loading: false, role: null };

beforeEach(() => {
  vi.clearAllMocks();
  h.auth = { ...signedOut };
  h.authCb = null;
  window.location.hash = "";
});

describe("Login", () => {
  it("links to the forgot-password page", () => {
    renderAt("/login");
    expect(screen.getByRole("link", { name: "Forgot password?" })).toHaveAttribute("href", "/forgot-password");
  });
});

describe("ForgotPassword", () => {
  it("requests a reset with redirectTo <origin>/reset-password and shows a neutral confirmation", async () => {
    h.resetPasswordForEmail.mockResolvedValue({ data: {}, error: null });
    renderAt("/forgot-password");
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: " user@example.com " } });
    fireEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    await waitFor(() => expect(screen.getByRole("status")).toBeInTheDocument());
    expect(h.resetPasswordForEmail).toHaveBeenCalledWith("user@example.com", {
      redirectTo: `${window.location.origin}/reset-password`,
    });
    expect(screen.getByRole("status").textContent).toContain("If an account exists for user@example.com");
  });

  it("shows the server error and re-enables the button (try/finally)", async () => {
    h.resetPasswordForEmail.mockResolvedValue({ data: null, error: { message: "rate limited" } });
    renderAt("/forgot-password");
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "a@b.co" } });
    fireEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith("rate limited"));
    expect(screen.getByRole("button", { name: "Send reset link" })).not.toBeDisabled();
  });

  it("recovers from a thrown network error", async () => {
    h.resetPasswordForEmail.mockRejectedValue(new TypeError("Failed to fetch"));
    renderAt("/forgot-password");
    fireEvent.change(screen.getByLabelText("Email"), { target: { value: "a@b.co" } });
    fireEvent.click(screen.getByRole("button", { name: "Send reset link" }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith(expect.stringContaining("Could not reach the server")));
    expect(screen.getByRole("button", { name: "Send reset link" })).not.toBeDisabled();
  });

  it("sends signed-in users to their dashboard", () => {
    h.auth = { session: { user: { id: "u" } }, loading: false, role: "student" };
    renderAt("/forgot-password");
    expect(screen.getByTestId("where").textContent).toBe("/student");
  });
});

describe("ResetPassword", () => {
  it("explains an unusable link and offers a new one", () => {
    renderAt("/reset-password");
    expect(screen.getByRole("alert").textContent).toContain("invalid or has expired");
    expect(screen.getByRole("link", { name: "Request a new link" })).toHaveAttribute("href", "/forgot-password");
  });

  it("shows the expiry message from the link fragment", () => {
    window.location.hash = "#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired";
    renderAt("/reset-password");
    expect(screen.getByRole("alert").textContent).toContain("expired or was already used");
  });

  it("shows the form after a PASSWORD_RECOVERY event and updates the password", async () => {
    h.updateUser.mockResolvedValue({ data: {}, error: null });
    renderAt("/reset-password");
    expect(screen.queryByLabelText("New password")).not.toBeInTheDocument();
    act(() => h.authCb!("PASSWORD_RECOVERY"));
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "newpass123" } });
    fireEvent.change(screen.getByLabelText("Confirm new password"), { target: { value: "newpass123" } });
    fireEvent.click(screen.getByRole("button", { name: "Update password" }));
    await waitFor(() => expect(h.updateUser).toHaveBeenCalledWith({ password: "newpass123" }));
    await waitFor(() => expect(h.toastSuccess).toHaveBeenCalled());
  });

  it("shows the form when the recovery link already created a session", () => {
    h.auth = { session: { user: { id: "u" } }, loading: false, role: "student" };
    renderAt("/reset-password");
    expect(screen.getByLabelText("New password")).toBeInTheDocument();
  });

  it("rejects mismatched or too-short passwords without calling the API", () => {
    h.auth = { session: { user: { id: "u" } }, loading: false, role: "student" };
    renderAt("/reset-password");
    const pw = screen.getByLabelText("New password");
    const confirm = screen.getByLabelText("Confirm new password");
    fireEvent.change(pw, { target: { value: "newpass123" } });
    fireEvent.change(confirm, { target: { value: "different1" } });
    fireEvent.submit(pw.closest("form")!);
    expect(h.toastError).toHaveBeenCalledWith("The two passwords don't match.");
    fireEvent.change(pw, { target: { value: "abc" } });
    fireEvent.change(confirm, { target: { value: "abc" } });
    fireEvent.submit(pw.closest("form")!);
    expect(h.toastError).toHaveBeenCalledWith(expect.stringContaining("at least 6"));
    expect(h.updateUser).not.toHaveBeenCalled();
  });

  it("surfaces update errors and re-enables the button (try/finally)", async () => {
    h.auth = { session: { user: { id: "u" } }, loading: false, role: "student" };
    h.updateUser.mockResolvedValue({ data: null, error: { message: "Password should be different" } });
    renderAt("/reset-password");
    fireEvent.change(screen.getByLabelText("New password"), { target: { value: "newpass123" } });
    fireEvent.change(screen.getByLabelText("Confirm new password"), { target: { value: "newpass123" } });
    fireEvent.click(screen.getByRole("button", { name: "Update password" }));
    await waitFor(() => expect(h.toastError).toHaveBeenCalledWith("Password should be different"));
    expect(screen.getByRole("button", { name: "Update password" })).not.toBeDisabled();
  });
});
