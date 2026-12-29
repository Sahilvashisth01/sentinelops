import * as React from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy, Trash2, UserPlus, Users } from 'lucide-react';
import { toast } from 'sonner';
import { orgApi } from '@/services';
import { errorMessage } from '@/api/client';
import { useAuth } from '@/contexts/AuthContext';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input, Select } from '@/components/ui/input';
import { ConfirmDialog } from '@/components/ui/confirm';
import { Table, TBody, TD, TH, THead, TR } from '@/components/ui/table';
import { EmptyState, ErrorState, LoadingRows, PageHeader } from '@/components/common/states';
import type { Role } from '@/types';
import { When } from '@/components/common/When';

const ROLE_HELP: Record<Role, string> = {
  ADMIN: 'Full access: team, policies, alert channels, status pages, settings',
  MEMBER: 'Manage monitors, incidents, maintenance; test channels',
  VIEWER: 'Read-only access to dashboards and incidents',
};

export function TeamPage() {
  const { currentOrg, user, can } = useAuth();
  const qc = useQueryClient();
  const orgId = currentOrg?.id ?? '';
  const isAdmin = can('ADMIN');
  const members = useQuery({ queryKey: ['members', orgId], queryFn: () => orgApi.members(orgId), enabled: !!orgId });
  const invitations = useQuery({ queryKey: ['invitations', orgId], queryFn: () => orgApi.invitations(orgId), enabled: !!orgId && isAdmin });
  const [email, setEmail] = React.useState('');
  const [role, setRole] = React.useState<Role>('MEMBER');
  const [busy, setBusy] = React.useState(false);
  const [inviteLink, setInviteLink] = React.useState<string | null>(null);
  const refresh = () => { qc.invalidateQueries({ queryKey: ['members', orgId] }); qc.invalidateQueries({ queryKey: ['invitations', orgId] }); };

  const invite = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await orgApi.addMember(orgId, email.trim(), role);
      if (r.member) toast.success(`${r.member.fullName} added to ${currentOrg?.name}`);
      else toast.success(`Invitation sent to ${email}`);
      setInviteLink(r.devInviteToken ? `${window.location.origin}/register?invite=${r.devInviteToken}` : null);
      setEmail('');
      refresh();
    } catch (err) { toast.error(errorMessage(err)); } finally { setBusy(false); }
  };

  const changeRole = async (memberId: string, r: Role) => {
    try { await orgApi.updateMember(orgId, memberId, r); toast.success('Role updated'); refresh(); } catch (e) { toast.error(errorMessage(e)); }
  };

  return (
    <div>
      <PageHeader title="Team" description={`Members of ${currentOrg?.name ?? 'this organization'} and their roles`} />
      {isAdmin && (
        <Card className="mb-4">
          <CardHeader><div><CardTitle>Invite a teammate</CardTitle><CardDescription>Existing SentinelOps users are added immediately; others receive an email invitation valid for 7 days.</CardDescription></div></CardHeader>
          <CardContent>
            <form onSubmit={invite} className="flex flex-wrap items-end gap-2">
              <Input type="email" required placeholder="teammate@company.com" className="w-72" value={email} onChange={(e) => setEmail(e.target.value)} aria-label="Email" />
              <Select className="w-36" value={role} onChange={(e) => setRole(e.target.value as Role)} aria-label="Role">
                <option value="ADMIN">Admin</option><option value="MEMBER">Member</option><option value="VIEWER">Viewer</option>
              </Select>
              <Button type="submit" loading={busy}><UserPlus /> Invite</Button>
              <span className="text-xs text-muted-foreground">{ROLE_HELP[role]}</span>
            </form>
            {inviteLink && (
              <div className="mt-3 flex items-center gap-2 rounded-md border border-dashed p-2 text-xs">
                <span className="text-muted-foreground">Development mode invite link (email delivery may be unavailable):</span>
                <code className="truncate">{inviteLink}</code>
                <Button size="sm" variant="ghost" onClick={() => { navigator.clipboard?.writeText(inviteLink); toast.success('Copied'); }}><Copy /></Button>
              </div>
            )}
          </CardContent>
        </Card>
      )}

      <Card>
        <CardContent className="pt-4">
          {members.isError ? <ErrorState error={members.error} onRetry={() => members.refetch()} /> : !members.data ? <LoadingRows rows={3} /> :
            members.data.length === 0 ? <EmptyState icon={Users} title="No members" /> : (
              <Table>
                <THead><TR><TH>Name</TH><TH>Email</TH><TH>Role</TH><TH>Joined</TH><TH /></TR></THead>
                <TBody>
                  {members.data.map((m) => {
                    const self = m.userId === user?.id;
                    return (
                      <TR key={m.id}>
                        <TD className="font-medium">{m.fullName} {self && <Badge variant="outline">you</Badge>}</TD>
                        <TD className="text-xs text-muted-foreground">{m.email}</TD>
                        <TD>
                          {isAdmin && !self ? (
                            <Select className="h-8 w-32 text-xs" value={m.role} onChange={(e) => changeRole(m.id, e.target.value as Role)} aria-label={`Role for ${m.fullName}`}>
                              <option value="ADMIN">Admin</option><option value="MEMBER">Member</option><option value="VIEWER">Viewer</option>
                            </Select>
                          ) : <Badge variant={m.role === 'ADMIN' ? 'primary' : 'outline'}>{m.role}</Badge>}
                        </TD>
                        <TD className="text-xs"><When iso={m.joinedAt} relative /></TD>
                        <TD>
                          {isAdmin && !self && (
                            <ConfirmDialog title={`Remove ${m.fullName}?`} description="They immediately lose access to this organization's monitors, incidents and settings." confirmLabel="Remove"
                              onConfirm={async () => { try { await orgApi.removeMember(orgId, m.id); toast.success('Member removed'); refresh(); } catch (e) { toast.error(errorMessage(e)); } }}
                              trigger={<Button size="icon" variant="ghost" aria-label={`Remove ${m.fullName}`}><Trash2 /></Button>} />
                          )}
                        </TD>
                      </TR>
                    );
                  })}
                </TBody>
              </Table>
            )}
        </CardContent>
      </Card>

      {isAdmin && (invitations.data?.length ?? 0) > 0 && (
        <Card className="mt-4">
          <CardHeader><CardTitle>Pending invitations</CardTitle></CardHeader>
          <CardContent>
            <Table>
              <THead><TR><TH>Email</TH><TH>Role</TH><TH>Status</TH><TH>Expires</TH><TH /></TR></THead>
              <TBody>
                {invitations.data!.map((i) => (
                  <TR key={i.id}>
                    <TD>{i.email}</TD>
                    <TD><Badge variant="outline">{i.role}</Badge></TD>
                    <TD className="text-xs">{i.status}</TD>
                    <TD className="text-xs"><When iso={i.expiresAt} /></TD>
                    <TD>{i.status === 'PENDING' && (
                      <Button size="sm" variant="ghost" onClick={async () => { try { await orgApi.revokeInvitation(orgId, i.id); toast.success('Invitation revoked'); refresh(); } catch (e) { toast.error(errorMessage(e)); } }}>Revoke</Button>
                    )}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </CardContent>
        </Card>
      )}
    </div>
  );
}
