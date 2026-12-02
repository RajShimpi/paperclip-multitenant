import { useState, type ReactNode } from "react";
import { useMutation } from "@tanstack/react-query";
import { useSearchParams } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ThemeToggle } from "@/components/ThemeToggle";
import { PaperclipLockup } from "@/components/PaperclipLockup";
import { TwoFactorSetupPanel } from "@/components/security/TwoFactorSetupPanel";
import { accountSecurityApi } from "@/api/multitenant";
import { describeError } from "@/api/errors";

/** Signed-out account pages: forgot password, reset password, required 2FA setup. */

function AccountShell({ title, description, children }: { title: string; description: string; children: ReactNode }) {
  return (
    <div className="fixed inset-0 flex justify-center overflow-y-auto bg-background">
      <div className="absolute top-4 right-4 z-10">
        <ThemeToggle />
      </div>
      <div className="w-full max-w-md px-8 py-12 my-auto flex flex-col gap-6">
        <PaperclipLockup className="h-5 w-auto" />
        <div className="flex flex-col gap-1">
          <h1 className="text-xl font-semibold">{title}</h1>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>
        {children}
      </div>
    </div>
  );
}

export function ForgotPasswordPage() {
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const request = useMutation({
    mutationFn: () => accountSecurityApi.requestPasswordReset(email.trim()),
    onError: (err) => setError(describeError(err).body),
  });
  return (
    <AccountShell title="Reset your password" description="Enter your account email. If it has an account, we will send a reset link that works once and expires in 30 minutes.">
      {request.isSuccess ? (
        <div className="flex flex-col gap-3" role="status">
          <p className="text-sm">Check your email for the reset link.</p>
          <a className="text-sm underline underline-offset-2" href="/auth">Back to sign in</a>
        </div>
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (email.trim() && !request.isPending) request.mutate();
          }}
        >
          <div className="flex flex-col gap-1">
            <Label htmlFor="reset-email">Email</Label>
            <Input id="reset-email" type="email" autoComplete="username" value={email} onChange={(event) => setEmail(event.target.value)} autoFocus />
          </div>
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
          <div className="flex items-center justify-between">
            <a className="text-sm text-muted-foreground underline underline-offset-2" href="/auth">Back to sign in</a>
            <Button type="submit" disabled={request.isPending || !email.trim()}>
              {request.isPending ? "Sending…" : "Send reset link"}
            </Button>
          </div>
        </form>
      )}
    </AccountShell>
  );
}

export function ResetPasswordPage() {
  const [searchParams] = useSearchParams();
  const token = searchParams.get("token") ?? "";
  const linkError = searchParams.get("error");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const reset = useMutation({
    mutationFn: () => accountSecurityApi.resetPassword(token, password),
    onError: (err) => setError(describeError(err).body),
  });
  if (!token || linkError) {
    return (
      <AccountShell title="This reset link does not work" description="It may have expired or already been used. Ask for a new one.">
        <a className="text-sm underline underline-offset-2" href="/auth/forgot-password">Send a new reset link</a>
      </AccountShell>
    );
  }
  return (
    <AccountShell title="Choose a new password" description="Use at least 12 characters. Resetting signs you out on every device.">
      {reset.isSuccess ? (
        <div className="flex flex-col gap-3" role="status">
          <p className="text-sm">Your password is changed.</p>
          <a className="text-sm underline underline-offset-2" href="/auth">Sign in</a>
        </div>
      ) : (
        <form
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (password.length < 12) return setError("Use at least 12 characters.");
            if (password !== confirmPassword) return setError("The passwords do not match.");
            if (!reset.isPending) reset.mutate();
          }}
        >
          <div className="flex flex-col gap-1">
            <Label htmlFor="new-password">New password</Label>
            <Input id="new-password" type="password" autoComplete="new-password" value={password} onChange={(event) => setPassword(event.target.value)} autoFocus />
          </div>
          <div className="flex flex-col gap-1">
            <Label htmlFor="confirm-password">Repeat the new password</Label>
            <Input id="confirm-password" type="password" autoComplete="new-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} />
          </div>
          {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
          <div className="flex justify-end">
            <Button type="submit" disabled={reset.isPending}>{reset.isPending ? "Saving…" : "Change password"}</Button>
          </div>
        </form>
      )}
    </AccountShell>
  );
}

/** Shown when the server answers `two_factor_required`: owners and admins must enroll first. */
export function TwoFactorRequiredPage() {
  return (
    <AccountShell title="Set up two-factor authentication" description="Company owners and admins need a second sign-in step before they can continue.">
      <TwoFactorSetupPanel onEnabled={() => window.setTimeout(() => window.location.assign("/"), 1500)} />
    </AccountShell>
  );
}
