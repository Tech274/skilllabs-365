import { useState } from "react";
import { Link, Navigate } from "react-router-dom";
import { supabase } from "@/integrations/supabase/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card";
import { useAuth } from "@/hooks/use-auth";
import { toast } from "sonner";
import { Monitor, Mail } from "lucide-react";
import { RESET_PASSWORD_PATH, roleHome } from "@/lib/auth-redirect";

const ForgotPassword = () => {
  const { session, loading, role } = useAuth();
  const [email, setEmail] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [sentTo, setSentTo] = useState<string | null>(null);

  if (loading) return null;
  if (session) return <Navigate to={roleHome(role)} replace />;

  const handleRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    const target = email.trim();
    try {
      const { error } = await supabase.auth.resetPasswordForEmail(target, {
        redirectTo: `${window.location.origin}${RESET_PASSWORD_PATH}`,
      });
      if (error) {
        toast.error(error.message);
      } else {
        // Same message whether or not the address has an account (no account enumeration).
        setSentTo(target);
      }
    } catch {
      toast.error("Could not reach the server. Check your connection and try again.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-background p-4">
      <Card className="w-full max-w-md border-border/50 bg-card/80 backdrop-blur">
        <CardHeader className="text-center space-y-2">
          <div className="mx-auto w-12 h-12 rounded-xl bg-primary/10 flex items-center justify-center mb-2">
            <Monitor className="w-6 h-6 text-primary" />
          </div>
          <CardTitle className="text-2xl font-bold text-foreground">Reset your password</CardTitle>
          <CardDescription className="text-muted-foreground">
            {sentTo
              ? "Check your inbox"
              : "Enter your account email and we'll send you a reset link."}
          </CardDescription>
        </CardHeader>
        {sentTo ? (
          <>
            <CardContent>
              <p className="text-sm text-muted-foreground text-center" role="status">
                If an account exists for <span className="font-medium text-foreground">{sentTo}</span>, a password
                reset link is on its way. The link expires after a short time, so use it soon.
              </p>
            </CardContent>
            <CardFooter className="flex flex-col gap-3">
              <Button type="button" variant="outline" className="w-full" onClick={() => setSentTo(null)}>
                Use a different email
              </Button>
              <Link to="/login" className="text-sm text-primary hover:underline">
                Back to sign in
              </Link>
            </CardFooter>
          </>
        ) : (
          <form onSubmit={handleRequest}>
            <CardContent className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="email">Email</Label>
                <div className="relative">
                  <Mail className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
                  <Input
                    id="email"
                    type="email"
                    placeholder="you@example.com"
                    className="pl-10"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                  />
                </div>
              </div>
            </CardContent>
            <CardFooter className="flex flex-col gap-3">
              <Button type="submit" className="w-full" disabled={submitting}>
                {submitting ? "Sending…" : "Send reset link"}
              </Button>
              <Link to="/login" className="text-sm text-primary hover:underline">
                Back to sign in
              </Link>
            </CardFooter>
          </form>
        )}
      </Card>
    </div>
  );
};

export default ForgotPassword;
