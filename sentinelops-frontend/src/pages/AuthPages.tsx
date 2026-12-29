import * as React from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { Activity, ShieldCheck, Zap } from 'lucide-react';
import { useAuth } from '@/contexts/AuthContext';
import { authApi, orgApi } from '@/services';
import { errorMessage } from '@/api/client';
import { loginSchema, passwordRule, registerSchema, type LoginForm, type RegisterForm } from '@/schemas/auth';
import { Button } from '@/components/ui/button';
import { Field, Input } from '@/components/ui/input';
import { Logo } from '@/components/layout/AppShell';

function AuthLayout({ title, subtitle, children }: { title: string; subtitle?: string; children: React.ReactNode }) {
  return (
    <div className="grid min-h-screen lg:grid-cols-2">
      <div className="relative hidden overflow-hidden border-r bg-sidebar lg:flex lg:flex-col lg:justify-between lg:p-10">
        <div className="absolute inset-0 bg-grid opacity-40 [mask-image:radial-gradient(ellipse_at_top_left,black,transparent_70%)]" />
        <Logo className="relative" />
        <div className="relative max-w-md space-y-6">
          <h2 className="text-3xl font-semibold leading-tight tracking-tight">Know the moment your APIs break. Recover before your users notice.</h2>
          <ul className="space-y-3 text-sm text-muted-foreground">
            <li className="flex gap-3"><Activity className="h-4 w-4 text-primary" /> Distributed health checks with p95/p99 latency analytics</li>
            <li className="flex gap-3"><Zap className="h-4 w-4 text-status-degraded" /> Incident detection with flapping and deduplication built in</li>
            <li className="flex gap-3"><ShieldCheck className="h-4 w-4 text-status-up" /> Safe, approved recovery workflows with automatic verification</li>
          </ul>
        </div>
        <p className="relative text-xs text-muted-foreground">© SentinelOps</p>
      </div>
      <div className="flex items-center justify-center px-6 py-12">
        <div className="w-full max-w-sm">
          <Logo className="mb-8 lg:hidden" />
          <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
          {subtitle && <p className="mt-1 text-sm text-muted-foreground">{subtitle}</p>}
          <div className="mt-6">{children}</div>
        </div>
      </div>
    </div>
  );
}

/** Where to go after signing in: the protected page that sent the user here (same-app paths only). */
export function returnPath(state: unknown): string {
  const from = (state as { from?: unknown } | null)?.from;
  // Same-app paths only: '//host' and '/\host' are protocol-relative URLs in browsers.
  return typeof from === 'string' && /^\/(?![/\\])/.test(from) ? from : '/';
}

export function LoginPage() {
  const { login } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [error, setError] = React.useState<string | null>(null);
  const { register, handleSubmit, formState } = useForm<LoginForm>({ resolver: zodResolver(loginSchema) });
  const onSubmit = handleSubmit(async (v) => {
    setError(null);
    try {
      await login(v.email, v.password);
      navigate(returnPath(location.state), { replace: true });
    } catch (e) {
      setError(errorMessage(e));
    }
  });
  return (
    <AuthLayout title="Sign in" subtitle="Welcome back to SentinelOps">
      <form onSubmit={onSubmit} className="space-y-4" noValidate>
        <Field label="E-mail" htmlFor="email" error={formState.errors.email?.message}>
          <Input id="email" type="email" autoComplete="email" {...register('email')} />
        </Field>
        <Field label="Password" htmlFor="password" error={formState.errors.password?.message}>
          <Input id="password" type="password" autoComplete="current-password" {...register('password')} />
        </Field>
        {error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
        <Button type="submit" className="w-full" loading={formState.isSubmitting}>Sign in</Button>
        <div className="flex justify-between text-sm">
          <Link to="/forgot-password" className="text-muted-foreground hover:text-foreground">Forgot password?</Link>
          <Link to="/register" className="text-primary hover:underline">Create account</Link>
        </div>
      </form>
    </AuthLayout>
  );
}

export function RegisterPage() {
  const { register: signup } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const invite = params.get('invite') ?? undefined;
  const [error, setError] = React.useState<string | null>(null);
  const { register, handleSubmit, formState } = useForm<RegisterForm>({ resolver: zodResolver(registerSchema) });
  const onSubmit = handleSubmit(async (v) => {
    setError(null);
    try {
      await signup({ ...v, organizationName: invite ? undefined : v.organizationName || undefined, invitationToken: invite });
      toast.success('Account created');
      navigate(invite || v.organizationName ? '/' : '/onboarding');
    } catch (e) {
      setError(errorMessage(e));
    }
  });
  return (
    <AuthLayout title="Create your account" subtitle={invite ? 'You have been invited to join an organization' : 'Start monitoring your APIs in minutes'}>
      <form onSubmit={onSubmit} className="space-y-4" noValidate>
        <Field label="Full name" htmlFor="fullName" error={formState.errors.fullName?.message}>
          <Input id="fullName" autoComplete="name" {...register('fullName')} />
        </Field>
        <Field label="Work e-mail" htmlFor="email" error={formState.errors.email?.message}>
          <Input id="email" type="email" autoComplete="email" {...register('email')} />
        </Field>
        <Field label="Password" htmlFor="password" error={formState.errors.password?.message} hint="10+ characters with letters and digits">
          <Input id="password" type="password" autoComplete="new-password" {...register('password')} />
        </Field>
        {!invite && (
          <Field label="Organization name" htmlFor="organizationName" hint="You can also create one later">
            <Input id="organizationName" placeholder="Acme Inc" {...register('organizationName')} />
          </Field>
        )}
        {error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
        <Button type="submit" className="w-full" loading={formState.isSubmitting}>Create account</Button>
        <p className="text-center text-sm text-muted-foreground">
          Already have an account?{' '}
          <Link to="/login" state={invite ? { from: `/invite?token=${encodeURIComponent(invite)}` } : undefined} className="text-primary hover:underline">
            {invite ? 'Sign in to accept the invitation' : 'Sign in'}
          </Link>
        </p>
      </form>
    </AuthLayout>
  );
}

export function ForgotPasswordPage() {
  const [sent, setSent] = React.useState<{ message: string; devToken?: string } | null>(null);
  const { register, handleSubmit, formState } = useForm<{ email: string }>({ resolver: zodResolver(z.object({ email: z.string().email() })) });
  return (
    <AuthLayout title="Reset your password" subtitle="We'll e-mail you a reset link">
      {sent ? (
        <div className="space-y-4 text-sm">
          <p className="rounded-md border bg-card px-3 py-3">{sent.message}</p>
          {sent.devToken && (
            <p className="text-muted-foreground">
              Development mode: <Link className="text-primary underline" to={`/reset-password?token=${sent.devToken}`}>open reset link</Link>
            </p>
          )}
          <Link to="/login" className="text-primary hover:underline">Back to sign in</Link>
        </div>
      ) : (
        <form className="space-y-4" noValidate onSubmit={handleSubmit(async (v) => {
          try { setSent(await authApi.forgot(v.email)); } catch (e) { toast.error(errorMessage(e)); }
        })}>
          <Field label="E-mail" htmlFor="email" error={formState.errors.email?.message}>
            <Input id="email" type="email" {...register('email')} />
          </Field>
          <Button type="submit" className="w-full" loading={formState.isSubmitting}>Send reset link</Button>
          <Link to="/login" className="block text-center text-sm text-muted-foreground hover:text-foreground">Back to sign in</Link>
        </form>
      )}
    </AuthLayout>
  );
}

export function ResetPasswordPage() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const token = params.get('token') ?? '';
  const { register, handleSubmit, formState } = useForm<{ password: string }>({ resolver: zodResolver(z.object({ password: passwordRule })) });
  return (
    <AuthLayout title="Choose a new password">
      <form className="space-y-4" noValidate onSubmit={handleSubmit(async (v) => {
        try {
          await authApi.reset(token, v.password);
          toast.success('Password updated. Please sign in.');
          navigate('/login');
        } catch (e) { toast.error(errorMessage(e)); }
      })}>
        <Field label="New password" htmlFor="password" error={formState.errors.password?.message}>
          <Input id="password" type="password" autoComplete="new-password" {...register('password')} />
        </Field>
        <Button type="submit" className="w-full" loading={formState.isSubmitting} disabled={!token}>Update password</Button>
      </form>
    </AuthLayout>
  );
}

export function VerifyEmailPage() {
  const [params] = useSearchParams();
  const [state, setState] = React.useState<'pending' | 'ok' | 'error'>('pending');
  const [message, setMessage] = React.useState('');
  React.useEffect(() => {
    const token = params.get('token');
    if (!token) { setState('error'); setMessage('Missing token'); return; }
    authApi.verify(token).then(() => setState('ok')).catch((e) => { setState('error'); setMessage(errorMessage(e)); });
  }, [params]);
  return (
    <AuthLayout title="E-mail verification">
      <p className="text-sm">{state === 'pending' ? 'Verifying…' : state === 'ok' ? 'Your e-mail address is verified.' : message}</p>
      <Link to="/" className="mt-4 inline-block text-sm text-primary hover:underline">Continue</Link>
    </AuthLayout>
  );
}

export function OnboardingPage() {
  const { reloadOrganizations, switchOrg } = useAuth();
  const navigate = useNavigate();
  const { register, handleSubmit, formState } = useForm<{ name: string }>({ resolver: zodResolver(z.object({ name: z.string().min(2).max(120) })) });
  return (
    <AuthLayout title="Create an organization" subtitle="Organizations own monitors, incidents and alert channels. Invite your team later.">
      <form className="space-y-4" noValidate onSubmit={handleSubmit(async (v) => {
        try {
          const org = await orgApi.create(v.name);
          await reloadOrganizations();
          switchOrg(org.id);
          navigate('/');
        } catch (e) { toast.error(errorMessage(e)); }
      })}>
        <Field label="Organization name" htmlFor="name" error={formState.errors.name?.message}>
          <Input id="name" placeholder="Acme Inc" {...register('name')} />
        </Field>
        <Button type="submit" className="w-full" loading={formState.isSubmitting}>Create organization</Button>
      </form>
    </AuthLayout>
  );
}

/** Accepts an organization invitation with the signed-in account (invitations sent before the user had an account). */
export function AcceptInvitationPage() {
  const { reloadOrganizations, switchOrg, user } = useAuth();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const token = params.get('token') ?? '';
  const [error, setError] = React.useState<string | null>(token ? null : 'This invitation link is incomplete.');
  const [busy, setBusy] = React.useState(false);
  const accept = async () => {
    setBusy(true);
    setError(null);
    try {
      const { organizationId } = await orgApi.acceptInvitation(token);
      await reloadOrganizations();
      switchOrg(organizationId);
      toast.success('Invitation accepted');
      navigate('/', { replace: true });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <AuthLayout title="Join organization" subtitle={`Accept the invitation as ${user?.email ?? 'your account'}. Invitations are tied to the e-mail address they were sent to.`}>
      <div className="space-y-4">
        {error && <p role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{error}</p>}
        <Button className="w-full" onClick={accept} loading={busy} disabled={!token}>Accept invitation</Button>
        <p className="text-center text-sm text-muted-foreground"><Link to="/" className="hover:text-foreground">Not now</Link></p>
      </div>
    </AuthLayout>
  );
}
