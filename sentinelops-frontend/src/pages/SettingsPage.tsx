import * as React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, KeyRound, Plus } from 'lucide-react';
import { toast } from 'sonner';
import { authApi, orgApi } from '@/services';
import { errorMessage } from '@/api/client';
import { useAuth } from '@/contexts/AuthContext';
import { useTheme } from '@/contexts/ThemeContext';
import { passwordRule } from '@/schemas/auth';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Checkbox, Field, Input, Select } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { ConfirmDialog } from '@/components/ui/confirm';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { EmptyState, LoadingRows, PageHeader } from '@/components/common/states';
import type { Role } from '@/types';
import { When } from '@/components/common/When';
import { viewerTimeZone } from '@/utils/format';

export function SettingsPage() {
  const { can } = useAuth();
  return (
    <div>
      <PageHeader title="Settings" description="Profile, security, preferences and organization configuration" />
      <Tabs defaultValue="profile">
        <TabsList>
          <TabsTrigger value="profile">Profile</TabsTrigger>
          <TabsTrigger value="security">Security</TabsTrigger>
          <TabsTrigger value="preferences">Preferences</TabsTrigger>
          <TabsTrigger value="organization">Organization</TabsTrigger>
          {can('ADMIN') && <TabsTrigger value="api-keys">API keys</TabsTrigger>}
        </TabsList>
        <TabsContent value="profile"><ProfileTab /></TabsContent>
        <TabsContent value="security"><SecurityTab /></TabsContent>
        <TabsContent value="preferences"><PreferencesTab /></TabsContent>
        <TabsContent value="organization"><OrganizationTab /></TabsContent>
        {can('ADMIN') && <TabsContent value="api-keys"><ApiKeysTab /></TabsContent>}
      </Tabs>
    </div>
  );
}

function ProfileTab() {
  const { user, setUser } = useAuth();
  const [fullName, setFullName] = React.useState(user?.fullName ?? '');
  const [saving, setSaving] = React.useState(false);
  if (!user) return null;
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try { setUser(await authApi.updateProfile({ fullName })); toast.success('Profile saved'); } catch (err) { toast.error(errorMessage(err)); } finally { setSaving(false); }
  };
  const resend = async () => {
    try {
      const r = await authApi.resendVerification();
      toast.success(r.devToken ? 'Verification link generated (development mode)' : r.message);
      if (r.devToken) window.location.assign(`/verify-email?token=${r.devToken}`);
    } catch (err) { toast.error(errorMessage(err)); }
  };
  return (
    <Card className="max-w-xl">
      <CardHeader><CardTitle>Profile</CardTitle></CardHeader>
      <CardContent>
        <form onSubmit={save} className="space-y-4">
          <Field label="Full name"><Input required maxLength={120} value={fullName} onChange={(e) => setFullName(e.target.value)} /></Field>
          <Field label="Email">
            <div className="flex items-center gap-2">
              <Input value={user.email} disabled />
              {user.emailVerified ? <Badge variant="up">Verified</Badge> : <Button type="button" variant="outline" size="sm" onClick={resend}>Verify</Button>}
            </div>
          </Field>
          <p className="text-xs text-muted-foreground">Member since <When iso={user.createdAt} /></p>
          <Button type="submit" loading={saving}>Save profile</Button>
        </form>
      </CardContent>
    </Card>
  );
}

function SecurityTab() {
  const [current, setCurrent] = React.useState('');
  const [next, setNext] = React.useState('');
  const [error, setError] = React.useState<string | undefined>();
  const [saving, setSaving] = React.useState(false);
  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    const parsed = passwordRule.safeParse(next);
    if (!parsed.success) { setError(parsed.error.issues[0]?.message); return; }
    setError(undefined);
    setSaving(true);
    try {
      await authApi.changePassword(current, next);
      toast.success('Password changed. Other sessions were signed out.');
      setCurrent(''); setNext('');
    } catch (err) { toast.error(errorMessage(err)); } finally { setSaving(false); }
  };
  return (
    <Card className="max-w-xl">
      <CardHeader><div><CardTitle>Change password</CardTitle><CardDescription>Changing your password revokes all refresh tokens, signing out other devices.</CardDescription></div></CardHeader>
      <CardContent>
        <form onSubmit={save} className="space-y-4">
          <Field label="Current password"><Input type="password" autoComplete="current-password" required value={current} onChange={(e) => setCurrent(e.target.value)} /></Field>
          <Field label="New password" error={error} hint="At least 10 characters with a letter and a digit">
            <Input type="password" autoComplete="new-password" required value={next} onChange={(e) => setNext(e.target.value)} />
          </Field>
          <Button type="submit" loading={saving}>Update password</Button>
        </form>
      </CardContent>
    </Card>
  );
}

function PreferencesTab() {
  const { user, setUser } = useAuth();
  const { theme, setTheme } = useTheme();
  if (!user) return null;
  const update = async (patch: Partial<{ theme: 'dark' | 'light' | 'system'; notifyEmail: boolean; notifyInApp: boolean }>) => {
    try {
      const u = await authApi.updateProfile({ fullName: user.fullName, theme: patch.theme ?? theme, notifyEmail: patch.notifyEmail ?? user.notifyEmail, notifyInApp: patch.notifyInApp ?? user.notifyInApp });
      setUser(u);
      if (patch.theme) setTheme(patch.theme);
      toast.success('Preferences saved');
    } catch (err) { toast.error(errorMessage(err)); }
  };
  return (
    <Card className="max-w-xl">
      <CardHeader><CardTitle>Preferences</CardTitle></CardHeader>
      <CardContent className="space-y-5">
        <Field label="Theme">
          <Select value={theme} onChange={(e) => update({ theme: e.target.value as 'dark' | 'light' | 'system' })}>
            <option value="dark">Dark</option><option value="light">Light</option><option value="system">System</option>
          </Select>
        </Field>
        <p className="text-xs text-muted-foreground" data-testid="timezone-note">
          Dates and times are shown in your browser's time zone, <span className="font-medium text-foreground">{viewerTimeZone()}</span>. Hover any time for the full date.
        </p>
        <div className="space-y-2">
          <p className="text-xs font-medium text-muted-foreground">Personal notifications</p>
          <Checkbox label="In-app notifications (bell menu)" checked={user.notifyInApp} onChange={(e) => update({ notifyInApp: e.target.checked })} />
          <br />
          <Checkbox label="Email me about escalations in my organizations" checked={user.notifyEmail} onChange={(e) => update({ notifyEmail: e.target.checked })} />
        </div>
      </CardContent>
    </Card>
  );
}

function OrganizationTab() {
  const { currentOrg, can, reloadOrganizations, switchOrg } = useAuth();
  const [name, setName] = React.useState(currentOrg?.name ?? '');
  const [retention, setRetention] = React.useState(currentOrg?.checkRetentionDays ?? 30);
  const [newOrg, setNewOrg] = React.useState('');
  const [saving, setSaving] = React.useState(false);
  React.useEffect(() => { setName(currentOrg?.name ?? ''); setRetention(currentOrg?.checkRetentionDays ?? 30); }, [currentOrg]);
  if (!currentOrg) return null;
  const admin = can('ADMIN');

  const save = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try { await orgApi.update(currentOrg.id, { name, checkRetentionDays: retention }); await reloadOrganizations(); toast.success('Organization updated'); }
    catch (err) { toast.error(errorMessage(err)); } finally { setSaving(false); }
  };
  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    try { const o = await orgApi.create(newOrg); await reloadOrganizations(); switchOrg(o.id); setNewOrg(''); toast.success(`Switched to ${o.name}`); }
    catch (err) { toast.error(errorMessage(err)); }
  };

  return (
    <div className="grid max-w-4xl gap-4 lg:grid-cols-2">
      <Card>
        <CardHeader><div><CardTitle>{currentOrg.name}</CardTitle><CardDescription>Your role: {currentOrg.role.toLowerCase()} · slug {currentOrg.slug}</CardDescription></div></CardHeader>
        <CardContent>
          <form onSubmit={save} className="space-y-4">
            <Field label="Organization name"><Input required minLength={2} maxLength={120} disabled={!admin} value={name} onChange={(e) => setName(e.target.value)} /></Field>
            <Field label="Raw check retention (days)" hint="Raw check results older than this are deleted; hourly rollups and incident history are kept.">
              <Input type="number" min={1} max={365} disabled={!admin} value={retention} onChange={(e) => setRetention(Number(e.target.value))} />
            </Field>
            {admin && <Button type="submit" loading={saving}>Save</Button>}
          </form>
        </CardContent>
      </Card>
      <Card>
        <CardHeader><div><CardTitle>Create another organization</CardTitle><CardDescription>Each organization has isolated monitors, incidents, credentials and team.</CardDescription></div></CardHeader>
        <CardContent>
          <form onSubmit={create} className="flex gap-2">
            <Input required minLength={2} maxLength={120} placeholder="Organization name" value={newOrg} onChange={(e) => setNewOrg(e.target.value)} aria-label="New organization name" />
            <Button type="submit"><Plus /> Create</Button>
          </form>
        </CardContent>
      </Card>
    </div>
  );
}

function ApiKeysTab() {
  const { currentOrg } = useAuth();
  const qc = useQueryClient();
  const orgId = currentOrg?.id ?? '';
  const keys = useQuery({ queryKey: ['api-keys', orgId], queryFn: () => orgApi.apiKeys(orgId), enabled: !!orgId });
  const [name, setName] = React.useState('');
  const [role, setRole] = React.useState<Role>('VIEWER');
  const [secret, setSecret] = React.useState<string | null>(null);
  const create = async (e: React.FormEvent) => {
    e.preventDefault();
    try { const r = await orgApi.createApiKey(orgId, name, role); setSecret(r.secret); setName(''); qc.invalidateQueries({ queryKey: ['api-keys', orgId] }); }
    catch (err) { toast.error(errorMessage(err)); }
  };
  return (
    <div className="max-w-4xl space-y-4">
      <Card>
        <CardHeader><div><CardTitle>Create API key</CardTitle><CardDescription>Use with the <code>X-API-Key</code> header for CI or automation. Keys are hashed; the secret is shown once.</CardDescription></div></CardHeader>
        <CardContent>
          <form onSubmit={create} className="flex flex-wrap gap-2">
            <Input required maxLength={80} placeholder="Key name (e.g. CI pipeline)" className="w-72" value={name} onChange={(e) => setName(e.target.value)} aria-label="Key name" />
            <Select className="w-36" value={role} onChange={(e) => setRole(e.target.value as Role)} aria-label="Key role">
              <option value="VIEWER">Viewer</option><option value="MEMBER">Member</option><option value="ADMIN">Admin</option>
            </Select>
            <Button type="submit"><KeyRound /> Create key</Button>
          </form>
          {secret && (
            <div className="mt-3 rounded-md border border-status-degraded/40 bg-status-degraded/5 p-3 text-xs">
              <p className="mb-1 font-medium">Copy this key now. It will not be shown again.</p>
              <div className="flex items-center gap-2"><code className="break-all">{secret}</code>
                <Button size="sm" variant="ghost" onClick={() => { navigator.clipboard?.writeText(secret); toast.success('Copied'); }}><Copy /></Button></div>
            </div>
          )}
        </CardContent>
      </Card>
      <Card>
        <CardContent className="pt-4">
          {!keys.data ? <LoadingRows rows={2} /> : keys.data.length === 0 ? <EmptyState icon={KeyRound} title="No API keys" /> : (
            <Table>
              <THead><TR><TH>Name</TH><TH>Prefix</TH><TH>Role</TH><TH>Last used</TH><TH>Created</TH><TH /></TR></THead>
              <TBody>
                {keys.data.map((k) => (
                  <TR key={k.id}>
                    <TD className="font-medium">{k.name}</TD>
                    <TD className="font-mono text-xs">{k.prefix}…</TD>
                    <TD><Badge variant="outline">{k.role}</Badge></TD>
                    <TD className="text-xs"><When iso={k.lastUsedAt} relative /></TD>
                    <TD className="text-xs"><When iso={k.createdAt} /></TD>
                    <TD>{k.revokedAt ? <Badge variant="paused">Revoked</Badge> : (
                      <ConfirmDialog title={`Revoke ${k.name}?`} description="Requests using this key will be rejected immediately." confirmLabel="Revoke"
                        onConfirm={async () => { try { await orgApi.revokeApiKey(orgId, k.id); qc.invalidateQueries({ queryKey: ['api-keys', orgId] }); } catch (e) { toast.error(errorMessage(e)); } }}
                        trigger={<Button size="sm" variant="ghost">Revoke</Button>} />
                    )}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
