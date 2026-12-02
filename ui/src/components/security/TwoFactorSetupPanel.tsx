import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { accountSecurityApi } from "@/api/multitenant";
import { describeError } from "@/api/errors";

/**
 * Two-factor authentication setup with an authenticator app (TOTP):
 * confirm the password, add the key to the app, then confirm with a code. Backup
 * codes are shown once. There is no QR code (no QR library ships with the UI): the
 * setup key and the otpauth link work with every authenticator app.
 */
export function TwoFactorSetupPanel({ onEnabled }: { onEnabled?: () => void }) {
  const [password, setPassword] = useState("");
  const [code, setCode] = useState("");
  const [setup, setSetup] = useState<{ totpURI: string; backupCodes: string[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const start = useMutation({
    mutationFn: () => accountSecurityApi.enableTwoFactor(password),
    onSuccess: (result) => {
      setError(null);
      setSetup(result);
      setPassword("");
    },
    onError: (err) => setError(describeError(err).body),
  });
  const confirm = useMutation({
    mutationFn: () => accountSecurityApi.verifyTotp(code.replace(/\s+/g, "")),
    onSuccess: () => {
      setError(null);
      setDone(true);
      onEnabled?.();
    },
    onError: (err) => setError(describeError(err).body),
  });
  const secret = setup ? new URL(setup.totpURI).searchParams.get("secret") : null;

  if (done) {
    return (
      <div className="flex flex-col gap-2" role="status">
        <p className="text-sm font-medium">Two-factor authentication is on.</p>
        <p className="text-sm text-muted-foreground">You will enter a code from your app each time you sign in.</p>
      </div>
    );
  }

  if (!setup) {
    return (
      <form
        className="flex flex-col gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          if (password.length > 0 && !start.isPending) start.mutate();
        }}
      >
        <p className="text-sm text-muted-foreground">Confirm your password to start setting up an authenticator app.</p>
        <div className="flex flex-col gap-1">
          <Label htmlFor="two-factor-password">Password</Label>
          <Input id="two-factor-password" type="password" autoComplete="current-password" value={password} onChange={(event) => setPassword(event.target.value)} />
        </div>
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <div className="flex justify-end">
          <Button type="submit" disabled={start.isPending || password.length === 0}>
            {start.isPending ? "Starting…" : "Set up authenticator app"}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (code.trim().length > 0 && !confirm.isPending) confirm.mutate();
      }}
    >
      <p className="text-sm">Add this key to your authenticator app (Google Authenticator, 1Password, Authy…), then enter the code it shows.</p>
      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">Setup key</span>
        <code className="break-all rounded-md bg-muted px-3 py-2 font-mono text-sm">{secret}</code>
        <a className="text-xs text-muted-foreground underline underline-offset-2" href={setup.totpURI}>Open in authenticator app</a>
      </div>
      <div className="flex flex-col gap-1">
        <span className="text-xs text-muted-foreground">Backup codes: save them somewhere safe; each works once if you lose your device.</span>
        <code className="grid grid-cols-2 gap-1 rounded-md bg-muted px-3 py-2 font-mono text-sm">
          {setup.backupCodes.map((backup) => <span key={backup}>{backup}</span>)}
        </code>
      </div>
      <div className="flex flex-col gap-1">
        <Label htmlFor="two-factor-confirm-code">Code from your app</Label>
        <Input id="two-factor-confirm-code" inputMode="numeric" autoComplete="one-time-code" value={code} onChange={(event) => setCode(event.target.value)} />
      </div>
      {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
      <div className="flex justify-end">
        <Button type="submit" disabled={confirm.isPending || code.trim().length === 0}>
          {confirm.isPending ? "Verifying…" : "Turn on two-factor authentication"}
        </Button>
      </div>
    </form>
  );
}
