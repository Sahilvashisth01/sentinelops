import * as React from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { session } from '@/api/client';
import { authApi, orgApi } from '@/services';
import type { AuthResponse, Organization, Role, User } from '@/types';

interface AuthState {
  status: 'loading' | 'authenticated' | 'anonymous';
  user: User | null;
  organizations: Organization[];
  currentOrg: Organization | null;
  role: Role | null;
  login: (email: string, password: string) => Promise<void>;
  register: (body: { email: string; password: string; fullName: string; organizationName?: string; invitationToken?: string }) => Promise<void>;
  logout: () => Promise<void>;
  switchOrg: (id: string) => void;
  reloadOrganizations: () => Promise<Organization[]>;
  setUser: (u: User) => void;
  can: (min: Role) => boolean;
}

const AuthContext = React.createContext<AuthState | null>(null);
const RANK: Record<Role, number> = { VIEWER: 0, MEMBER: 1, ADMIN: 2 };

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const qc = useQueryClient();
  const [status, setStatus] = React.useState<AuthState['status']>('loading');
  const [user, setUser] = React.useState<User | null>(null);
  const [organizations, setOrganizations] = React.useState<Organization[]>([]);
  const [orgId, setOrgId] = React.useState<string | null>(session.orgId);

  const loadOrgs = React.useCallback(async (preferred?: string | null) => {
    const orgs = await orgApi.list();
    setOrganizations(orgs);
    const pick = orgs.find((o) => o.id === preferred) ?? orgs.find((o) => o.id === session.orgId) ?? orgs[0] ?? null;
    session.setOrg(pick?.id ?? null);
    setOrgId(pick?.id ?? null);
    return orgs;
  }, []);

  const establish = React.useCallback(async (res: AuthResponse) => {
    session.accessToken = res.accessToken;
    setUser(res.user);
    await loadOrgs(res.defaultOrganizationId);
    setStatus('authenticated');
  }, [loadOrgs]);

  React.useEffect(() => {
    let cancelled = false;
    session.refresh().then(async (res) => {
      if (cancelled) return;
      if (res) await establish(res);
      else setStatus('anonymous');
    });
    const off = session.onExpired(() => {
      setUser(null);
      setStatus('anonymous');
      qc.clear();
    });
    return () => {
      cancelled = true;
      off();
    };
  }, [establish, qc]);

  const value: AuthState = {
    status,
    user,
    organizations,
    currentOrg: organizations.find((o) => o.id === orgId) ?? null,
    role: organizations.find((o) => o.id === orgId)?.role ?? null,
    login: async (email, password) => establish(await authApi.login(email, password)),
    register: async (body) => establish(await authApi.register(body)),
    logout: async () => {
      try {
        await authApi.logout();
      } finally {
        session.accessToken = null;
        setUser(null);
        setStatus('anonymous');
        qc.clear();
      }
    },
    switchOrg: (id) => {
      session.setOrg(id);
      setOrgId(id);
      qc.clear();
    },
    reloadOrganizations: () => loadOrgs(orgId),
    setUser,
    can: (min) => {
      const r = organizations.find((o) => o.id === orgId)?.role;
      return !!r && RANK[r] >= RANK[min];
    },
  };
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = React.useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

export { AuthContext };
export type { AuthState };
