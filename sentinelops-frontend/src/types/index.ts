export type Role = 'ADMIN' | 'MEMBER' | 'VIEWER';
export type MonitorStatus = 'UP' | 'DEGRADED' | 'DOWN' | 'PAUSED' | 'PENDING';
export type Severity = 'INFO' | 'WARNING' | 'MAJOR' | 'CRITICAL';
export type IncidentStatus = 'OPEN' | 'ACKNOWLEDGED' | 'INVESTIGATING' | 'RESOLVED' | 'CLOSED';
export type AuthType = 'NONE' | 'BEARER' | 'BASIC' | 'API_KEY' | 'CUSTOM_HEADERS';
export type HttpMethod = 'GET' | 'HEAD' | 'POST';
export type ChannelType = 'EMAIL' | 'SLACK' | 'WEBHOOK';
export type RecoveryActionType = 'RETRY_HEALTH_CHECK' | 'WEBHOOK' | 'NOTIFY_TEAM';
export type RangeKey = '1h' | '24h' | '7d' | '30d' | 'custom';

export interface Page<T> {
  content: T[];
  page: number;
  size: number;
  totalElements: number;
  totalPages: number;
}

export interface User {
  id: string;
  email: string;
  fullName: string;
  emailVerified: boolean;
  theme: 'dark' | 'light' | 'system';
  notifyEmail: boolean;
  notifyInApp: boolean;
  createdAt: string;
}

export interface AuthResponse {
  accessToken: string;
  expiresIn: number;
  user: User;
  defaultOrganizationId: string | null;
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  checkRetentionDays: number;
  role: Role;
  createdAt: string;
}

export interface Member {
  id: string;
  userId: string;
  email: string;
  fullName: string;
  role: Role;
  joinedAt: string;
}

export interface Invitation {
  id: string;
  email: string;
  role: Role;
  status: string;
  expiresAt: string;
  createdAt: string;
}

export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  role: Role;
  lastUsedAt: string | null;
  revokedAt: string | null;
  createdAt: string;
}

export interface MonitorSummary {
  id: string;
  name: string;
  url: string;
  httpMethod: HttpMethod;
  status: MonitorStatus;
  active: boolean;
  flapping: boolean;
  checkIntervalSeconds: number;
  lastCheckedAt: string | null;
  lastResponseTimeMs: number | null;
  lastStatusCode: number | null;
  lastFailureType: string | null;
  uptime24h: number | null;
  createdAt: string;
}

export interface HeaderView {
  name: string;
  maskedValue: string;
}

export interface Monitor {
  id: string;
  name: string;
  description: string | null;
  url: string;
  httpMethod: HttpMethod;
  postIsSafe: boolean;
  expectedStatusCodes: string;
  headers: HeaderView[];
  requestBody: string | null;
  authType: AuthType;
  authConfigured: boolean;
  authHint: string | null;
  checkIntervalSeconds: number;
  timeoutMs: number;
  expectedBodyContains: string | null;
  expectedJsonPath: string | null;
  expectedJsonValue: string | null;
  maxResponseTimeMs: number;
  retryCount: number;
  retryDelayMs: number;
  followRedirects: boolean;
  region: string;
  failureThreshold: number;
  recoveryThreshold: number;
  degradedThreshold: number;
  recoveryPolicyId: string | null;
  active: boolean;
  status: MonitorStatus;
  flapping: boolean;
  consecutiveFailures: number;
  consecutiveSuccesses: number;
  lastFailureType: string | null;
  lastCheckedAt: string | null;
  lastResponseTimeMs: number | null;
  lastStatusCode: number | null;
  lastStatusChangeAt: string | null;
  nextCheckAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface MonitorRequest {
  name: string;
  description?: string | null;
  url: string;
  httpMethod: HttpMethod;
  postIsSafe: boolean;
  expectedStatusCodes: string;
  headers: { name: string; value: string | null }[];
  requestBody?: string | null;
  authType: AuthType;
  auth?: { token?: string; username?: string; password?: string; headerName?: string; apiKey?: string } | null;
  checkIntervalSeconds: number;
  timeoutMs: number;
  expectedBodyContains?: string | null;
  expectedJsonPath?: string | null;
  expectedJsonValue?: string | null;
  maxResponseTimeMs: number;
  retryCount: number;
  retryDelayMs: number;
  followRedirects: boolean;
  region: string;
  failureThreshold: number;
  recoveryThreshold: number;
  degradedThreshold: number;
  recoveryPolicyId: string | null;
  active?: boolean;
}

export interface TestResult {
  result: 'SUCCESS' | 'DEGRADED' | 'FAILURE';
  failureType: string | null;
  message: string | null;
  httpStatus: number | null;
  responseTimeMs: number | null;
  responseSize: number | null;
  checkedAt: string;
}

export interface Check {
  id: number;
  monitorId: string;
  executionId: string;
  startedAt: string;
  completedAt: string;
  durationMs: number;
  responseTimeMs: number | null;
  httpStatus: number | null;
  responseSize: number | null;
  result: 'SUCCESS' | 'DEGRADED' | 'FAILURE';
  failureType: string | null;
  errorMessage: string | null;
  workerId: string;
  region: string;
  retryCount: number;
  kind: 'SCHEDULED' | 'MANUAL' | 'VERIFICATION';
}

export interface IncidentSummary {
  id: string;
  number: number;
  monitorId: string;
  monitorName: string | null;
  title: string;
  severity: Severity;
  status: IncidentStatus;
  kind: 'DOWN' | 'DEGRADED';
  failureType: string | null;
  rootCauseCategory: string | null;
  firstFailureAt: string;
  firstDetectedAt: string;
  lastDetectedAt: string;
  resolvedAt: string | null;
  durationSeconds: number;
  failedChecks: number;
  assigneeId: string | null;
  assigneeName: string | null;
  recoveryOutcome: string | null;
}

export interface TimelineEntry {
  id: string;
  type: string;
  message: string;
  actorId: string | null;
  actorName: string | null;
  createdAt: string;
}

export interface IncidentDetail {
  incident: IncidentSummary;
  description: string | null;
  recoveryAction: string | null;
  resolutionNote: string | null;
  acknowledgedAt: string | null;
  acknowledgedByName: string | null;
  timeline: TimelineEntry[];
}

export interface RecoveryPolicy {
  id: string;
  name: string;
  description: string | null;
  enabled: boolean;
  minSeverity: Severity;
  actions: RecoveryActionType[];
  initialDelaySeconds: number;
  maxAttempts: number;
  backoffBaseSeconds: number;
  backoffMultiplier: number;
  maxBackoffSeconds: number;
  cooldownSeconds: number;
  actionTimeoutSeconds: number;
  verificationChecks: number;
  verificationDelaySeconds: number;
  requiresApproval: boolean;
  webhookUrl: string | null;
  webhookSecretConfigured: boolean;
  webhookIdempotent: boolean;
  escalateOnFailure: boolean;
  monitorCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface RecoveryStep {
  id: string;
  attempt: number;
  action: string;
  status: 'SUCCEEDED' | 'FAILED' | 'SKIPPED';
  detail: string | null;
  durationMs: number | null;
  createdAt: string;
}

export interface RecoveryExecution {
  id: string;
  incidentId: string;
  incidentNumber: number;
  monitorId: string;
  monitorName: string | null;
  policyId: string | null;
  policyName: string | null;
  status: string;
  phase: string;
  attempt: number;
  maxAttempts: number;
  nextRunAt: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  durationSeconds: number | null;
  outcomeMessage: string | null;
  createdAt: string;
  steps: RecoveryStep[];
}

export interface RecoveryStats {
  total: number;
  succeeded: number;
  failed: number;
  escalated: number;
  active: number;
  successRate: number | null;
  avgAttempts: number | null;
  avgDurationSeconds: number | null;
}

export interface NotificationChannel {
  id: string;
  name: string;
  type: ChannelType;
  configHint: string;
  minSeverity: Severity;
  monitorIds: string[];
  notifyOnOpen: boolean;
  notifyOnResolve: boolean;
  notifyOnEscalation: boolean;
  cooldownSeconds: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Delivery {
  id: string;
  channelId: string | null;
  channelName: string | null;
  incidentId: string | null;
  monitorId: string | null;
  eventType: string;
  subject: string;
  severity: string | null;
  status: 'PENDING' | 'SENDING' | 'SENT' | 'FAILED' | 'SUPPRESSED';
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: string | null;
  lastError: string | null;
  sentAt: string | null;
  createdAt: string;
}

export interface InAppNotification {
  id: string;
  title: string;
  body: string;
  severity: string | null;
  link: string | null;
  readAt: string | null;
  createdAt: string;
}

export interface RangeInfo {
  from: string;
  to: string;
  bucketSeconds: number;
  source: string;
}

export interface UptimePoint {
  t: string;
  total: number;
  successful: number;
  degraded: number;
  failed: number;
  uptime: number | null;
}

export interface UptimeResponse {
  range: RangeInfo;
  summary: {
    totalChecks: number;
    successful: number;
    degraded: number;
    failed: number;
    uptime: number | null;
    errorRate: number | null;
    downtimeSeconds: number;
  };
  series: UptimePoint[];
}

export interface LatencyPoint {
  t: string;
  avg: number | null;
  p50: number | null;
  p95: number | null;
  p99: number | null;
  max: number | null;
}

export interface LatencyResponse {
  range: RangeInfo;
  summary: { avg: number | null; p50: number | null; p95: number | null; p99: number | null; max: number | null };
  series: LatencyPoint[];
}

export interface IncidentAnalytics {
  range: RangeInfo;
  total: number;
  active: number;
  resolved: number;
  mttdSeconds: number | null;
  mttrSeconds: number | null;
  bySeverity: Record<string, number>;
  byRootCause: Record<string, number>;
  series: { t: string; count: number }[];
}

export interface RecoveryAnalytics {
  range: RangeInfo;
  stats: RecoveryStats;
  series: { t: string; succeeded: number; failed: number }[];
}

export interface MonitorPerformance {
  monitorId: string;
  name: string;
  status: MonitorStatus;
  totalChecks: number;
  uptime: number | null;
  avgLatency: number | null;
  p95Latency: number | null;
  incidents: number;
}

export interface Overview {
  totalMonitors: number;
  up: number;
  degraded: number;
  down: number;
  paused: number;
  pending: number;
  openIncidents: number;
  uptime24h: number | null;
  avgLatency24h: number | null;
  failedChecks24h: number;
  totalChecks24h: number;
  recovery: RecoveryStats;
  recentIncidents: IncidentSummary[];
  recentChecks: Check[];
  monitorNames: Record<string, string>;
}

export interface StatusPage {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  published: boolean;
  publicUrl: string;
  components: { monitorId: string; displayName: string; monitorName: string | null; status: string | null }[];
  announcements: Announcement[];
  createdAt: string;
}

export interface Announcement {
  id: string;
  kind: 'INCIDENT' | 'MAINTENANCE' | 'INFO';
  title: string;
  body: string;
  startsAt: string;
  endsAt: string | null;
}

export interface PublicStatus {
  title: string;
  description: string | null;
  overallStatus: 'OPERATIONAL' | 'DEGRADED' | 'MAJOR_OUTAGE' | 'MAINTENANCE';
  components: { name: string; status: string; uptime90d: number | null; days: { date: string; uptime: number | null }[] }[];
  activeIncidents: PublicIncident[];
  pastIncidents: PublicIncident[];
  announcements: Announcement[];
  generatedAt: string;
}

export interface PublicIncident {
  title: string;
  status: string;
  impact: string;
  startedAt: string;
  resolvedAt: string | null;
}

export interface AuditLog {
  id: number;
  actorLabel: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  details: string | null;
  ipAddress: string | null;
  correlationId: string | null;
  createdAt: string;
}

export interface MaintenanceWindow {
  id: string;
  monitorId: string | null;
  monitorName: string | null;
  title: string;
  startsAt: string;
  endsAt: string;
  active: boolean;
}

export interface RealtimeEvent {
  /** Server event id (Redis stream id); absent on RESYNC. */
  id?: string;
  type:
    | 'MONITOR_STATUS_CHANGED'
    | 'INCIDENT_CREATED'
    | 'INCIDENT_UPDATED'
    | 'INCIDENT_RESOLVED'
    | 'RECOVERY_STARTED'
    | 'RECOVERY_UPDATED'
    | 'RECOVERY_COMPLETED'
    | 'ALERT_DELIVERED'
    | 'ALERT_FAILED'
    | 'METRICS_UPDATED'
    | 'NOTIFICATION_CREATED'
    /** Server asks the client to re-read everything (missed events could not be replayed). */
    | 'RESYNC';
  organizationId: string;
  payload: Record<string, unknown>;
  occurredAt: string;
}
