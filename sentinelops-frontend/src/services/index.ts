import { api, request } from '@/api/client';
import type * as T from '@/types';

type Q = Record<string, string | number | boolean | undefined | null>;

export const authApi = {
  login: (email: string, password: string) => request<T.AuthResponse>('/api/auth/login', { method: 'POST', body: { email, password }, org: false }),
  register: (body: { email: string; password: string; fullName: string; organizationName?: string; invitationToken?: string }) =>
    request<T.AuthResponse>('/api/auth/register', { method: 'POST', body, org: false }),
  logout: () => request<void>('/api/auth/logout', { method: 'POST', org: false }),
  forgot: (email: string) => request<{ message: string; devToken?: string }>('/api/auth/forgot-password', { method: 'POST', body: { email }, org: false }),
  reset: (token: string, password: string) => request<{ message: string }>('/api/auth/reset-password', { method: 'POST', body: { token, password }, org: false }),
  verify: (token: string) => request<{ message: string }>('/api/auth/verify-email', { method: 'POST', body: { token }, org: false }),
  resendVerification: () => request<{ message: string; devToken?: string }>('/api/auth/resend-verification', { method: 'POST', org: false }),
  me: () => request<T.User>('/api/auth/me', { org: false }),
  updateProfile: (body: { fullName: string; theme?: string; notifyEmail?: boolean; notifyInApp?: boolean }) =>
    request<T.User>('/api/auth/me', { method: 'PUT', body, org: false }),
  changePassword: (currentPassword: string, newPassword: string) =>
    request<void>('/api/auth/change-password', { method: 'POST', body: { currentPassword, newPassword }, org: false }),
};

export const orgApi = {
  list: () => request<T.Organization[]>('/api/organizations', { org: false }),
  create: (name: string) => request<T.Organization>('/api/organizations', { method: 'POST', body: { name }, org: false }),
  get: (id: string) => api.get<T.Organization>(`/api/organizations/${id}`),
  update: (id: string, body: { name: string; checkRetentionDays?: number }) => api.put<T.Organization>(`/api/organizations/${id}`, body),
  members: (id: string) => api.get<T.Member[]>(`/api/organizations/${id}/members`),
  addMember: (id: string, email: string, role: T.Role) =>
    api.post<{ member?: T.Member; invitation?: T.Invitation; devInviteToken?: string }>(`/api/organizations/${id}/members`, { email, role }),
  updateMember: (id: string, memberId: string, role: T.Role) => api.put<T.Member>(`/api/organizations/${id}/members/${memberId}`, { role }),
  removeMember: (id: string, memberId: string) => api.del(`/api/organizations/${id}/members/${memberId}`),
  invitations: (id: string) => api.get<T.Invitation[]>(`/api/organizations/${id}/invitations`),
  revokeInvitation: (id: string, invId: string) => api.del(`/api/organizations/${id}/invitations/${invId}`),
  acceptInvitation: (token: string) => request<{ organizationId: string }>('/api/organizations/invitations/accept', { method: 'POST', body: { token }, org: false }),
  apiKeys: (id: string) => api.get<T.ApiKey[]>(`/api/organizations/${id}/api-keys`),
  createApiKey: (id: string, name: string, role: T.Role) => api.post<{ key: T.ApiKey; secret: string }>(`/api/organizations/${id}/api-keys`, { name, role }),
  revokeApiKey: (id: string, keyId: string) => api.del(`/api/organizations/${id}/api-keys/${keyId}`),
};

export const monitorApi = {
  list: (q: Q) => api.get<T.Page<T.MonitorSummary>>('/api/monitors', q),
  get: (id: string) => api.get<T.Monitor>(`/api/monitors/${id}`),
  create: (body: T.MonitorRequest) => api.post<T.Monitor>('/api/monitors', body),
  update: (id: string, body: T.MonitorRequest) => api.put<T.Monitor>(`/api/monitors/${id}`, body),
  remove: (id: string) => api.del(`/api/monitors/${id}`),
  pause: (id: string) => api.post<T.Monitor>(`/api/monitors/${id}/pause`),
  resume: (id: string) => api.post<T.Monitor>(`/api/monitors/${id}/resume`),
  test: (id: string) => api.post<T.TestResult>(`/api/monitors/${id}/test`),
  testDraft: (body: T.MonitorRequest, existingId?: string) => api.post<T.TestResult>('/api/monitors/test', body, { existingId }),
  duplicate: (id: string) => api.post<T.Monitor>(`/api/monitors/${id}/duplicate`),
  bulkPause: (ids: string[]) => api.post<{ updated: number }>('/api/monitors/bulk/pause', { ids }),
  bulkResume: (ids: string[]) => api.post<{ updated: number }>('/api/monitors/bulk/resume', { ids }),
  checks: (id: string, q: Q) => api.get<T.Page<T.Check>>(`/api/monitors/${id}/checks`, q),
};

export const incidentApi = {
  list: (q: Q) => api.get<T.Page<T.IncidentSummary>>('/api/incidents', q),
  get: (id: string) => api.get<T.IncidentDetail>(`/api/incidents/${id}`),
  forMonitor: (monitorId: string) => api.get<T.Page<T.IncidentSummary>>(`/api/incidents/by-monitor/${monitorId}`, { size: 20 }),
  acknowledge: (id: string) => api.post<T.IncidentDetail>(`/api/incidents/${id}/acknowledge`),
  assign: (id: string, assigneeId: string | null) => api.post<T.IncidentDetail>(`/api/incidents/${id}/assign`, { assigneeId }),
  comment: (id: string, message: string) => api.post<T.IncidentDetail>(`/api/incidents/${id}/comments`, { message }),
  setStatus: (id: string, status: T.IncidentStatus, note?: string) => api.post<T.IncidentDetail>(`/api/incidents/${id}/status`, { status, note }),
  exportCsv: (q: Q) => request<string>('/api/incidents/export', { query: q, raw: true }),
};

export const recoveryApi = {
  policies: () => api.get<T.RecoveryPolicy[]>('/api/recovery/policies'),
  createPolicy: (body: unknown) => api.post<T.RecoveryPolicy>('/api/recovery/policies', body),
  updatePolicy: (id: string, body: unknown) => api.put<T.RecoveryPolicy>(`/api/recovery/policies/${id}`, body),
  deletePolicy: (id: string) => api.del(`/api/recovery/policies/${id}`),
  executions: (q: Q) => api.get<T.Page<T.RecoveryExecution>>('/api/recovery/executions', q),
  forIncident: (incidentId: string) => api.get<T.RecoveryExecution[]>(`/api/recovery/executions/by-incident/${incidentId}`),
  approve: (id: string) => api.post<T.RecoveryExecution>(`/api/recovery/executions/${id}/approve`),
  reject: (id: string) => api.post<T.RecoveryExecution>(`/api/recovery/executions/${id}/reject`),
  stats: (days = 30) => api.get<T.RecoveryStats>('/api/recovery/stats', { days }),
};

export const notificationApi = {
  channels: () => api.get<T.NotificationChannel[]>('/api/notifications/channels'),
  create: (body: unknown) => api.post<T.NotificationChannel>('/api/notifications/channels', body),
  update: (id: string, body: unknown) => api.put<T.NotificationChannel>(`/api/notifications/channels/${id}`, body),
  remove: (id: string) => api.del(`/api/notifications/channels/${id}`),
  test: (id: string) => api.post<{ delivered: boolean; status: string; error: string | null }>(`/api/notifications/channels/${id}/test`),
  deliveries: (q: Q) => api.get<T.Page<T.Delivery>>('/api/notifications/deliveries', q),
  retry: (id: string) => api.post<void>(`/api/notifications/deliveries/${id}/retry`),
  inbox: () => api.get<{ items: T.InAppNotification[]; unread: number }>('/api/notifications/inbox', { size: 20 }),
  read: (id: string) => api.post<void>(`/api/notifications/inbox/${id}/read`),
  readAll: () => api.post<void>('/api/notifications/inbox/read-all'),
};

export const analyticsApi = {
  overview: () => api.get<T.Overview>('/api/analytics/overview'),
  uptime: (q: Q) => api.get<T.UptimeResponse>('/api/analytics/uptime', q),
  latency: (q: Q) => api.get<T.LatencyResponse>('/api/analytics/latency', q),
  incidents: (q: Q) => api.get<T.IncidentAnalytics>('/api/analytics/incidents', q),
  recovery: (q: Q) => api.get<T.RecoveryAnalytics>('/api/analytics/recovery', q),
  monitors: (q: Q) => api.get<T.MonitorPerformance[]>('/api/analytics/monitors', q),
};

export const statusPageApi = {
  list: () => api.get<T.StatusPage[]>('/api/status-pages'),
  create: (body: unknown) => api.post<T.StatusPage>('/api/status-pages', body),
  update: (id: string, body: unknown) => api.put<T.StatusPage>(`/api/status-pages/${id}`, body),
  remove: (id: string) => api.del(`/api/status-pages/${id}`),
  announce: (id: string, body: unknown) => api.post<T.Announcement>(`/api/status-pages/${id}/announcements`, body),
  removeAnnouncement: (id: string, aid: string) => api.del(`/api/status-pages/${id}/announcements/${aid}`),
  publicStatus: (slug: string) => request<T.PublicStatus>(`/api/public/status/${slug}`, { org: false }),
};

export const auditApi = {
  list: (q: Q) => api.get<T.Page<T.AuditLog>>('/api/audit-logs', q),
};

export const maintenanceApi = {
  list: () => api.get<T.MaintenanceWindow[]>('/api/maintenance-windows'),
  create: (body: { title: string; monitorId: string | null; startsAt: string; endsAt: string }) =>
    api.post<T.MaintenanceWindow>('/api/maintenance-windows', body),
  remove: (id: string) => api.del(`/api/maintenance-windows/${id}`),
};
