/**
 * Allowed values of the enumerated VARCHAR columns. The database enforces them with CHECK constraints
 * (see prisma/migrations/0_init); these unions give the same guarantee at compile time.
 * Order matters where noted (it mirrors the former Java enum ordinals).
 */
const values = <T extends string>(...v: T[]) => Object.freeze(v);

/** Ordered lowest to highest privilege. */
export const ROLES = values('VIEWER', 'MEMBER', 'ADMIN');
export type Role = (typeof ROLES)[number];

/** Ordered lowest to highest severity. */
export const SEVERITIES = values('INFO', 'WARNING', 'MAJOR', 'CRITICAL');
export type Severity = (typeof SEVERITIES)[number];
/** Severity ordering INFO < WARNING < MAJOR < CRITICAL (Java Severity.atLeast). */
export const severityAtLeast = (s: string, min: string) => SEVERITIES.indexOf(s as Severity) >= SEVERITIES.indexOf(min as Severity);

export const INVITATION_STATUSES = values('PENDING', 'ACCEPTED', 'REVOKED');
export type InvitationStatus = (typeof INVITATION_STATUSES)[number];

export const HTTP_METHODS = values('GET', 'HEAD', 'POST');
export type HttpMethod = (typeof HTTP_METHODS)[number];

export const AUTH_TYPES = values('NONE', 'BEARER', 'BASIC', 'API_KEY', 'CUSTOM_HEADERS');
export type AuthType = (typeof AUTH_TYPES)[number];

export const MONITOR_STATUSES = values('UP', 'DEGRADED', 'DOWN', 'PAUSED', 'PENDING');
export type MonitorStatus = (typeof MONITOR_STATUSES)[number];

export const CHECK_RESULTS = values('SUCCESS', 'DEGRADED', 'FAILURE');
export type CheckResult = (typeof CHECK_RESULTS)[number];

export const CHECK_KINDS = values('SCHEDULED', 'MANUAL', 'VERIFICATION');
export type CheckKind = (typeof CHECK_KINDS)[number];

export const FAILURE_TYPES = values(
  'HTTP_5XX', 'UNEXPECTED_STATUS', 'CONNECTION_REFUSED', 'CONNECTION_TIMEOUT', 'CONNECTION_RESET', 'DNS_FAILURE',
  'TLS_ERROR', 'TIMEOUT', 'RESPONSE_VALIDATION', 'UNEXPECTED_BODY', 'MALFORMED_RESPONSE', 'HIGH_LATENCY',
  'RESPONSE_TOO_LARGE', 'BLOCKED_TARGET', 'UNKNOWN',
);
export type FailureType = (typeof FAILURE_TYPES)[number];

export const INCIDENT_STATUSES = values('OPEN', 'ACKNOWLEDGED', 'INVESTIGATING', 'RESOLVED', 'CLOSED');
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];
/** Statuses covered by the partial unique index ux_incidents_active_monitor. */
export const ACTIVE_INCIDENT_STATUSES: readonly IncidentStatus[] = ['OPEN', 'ACKNOWLEDGED', 'INVESTIGATING'];

export const INCIDENT_KINDS = values('DOWN', 'DEGRADED');
export type IncidentKind = (typeof INCIDENT_KINDS)[number];

export const RECOVERY_ACTION_TYPES = values('RETRY_HEALTH_CHECK', 'WEBHOOK', 'NOTIFY_TEAM');
export type RecoveryActionType = (typeof RECOVERY_ACTION_TYPES)[number];

export const RECOVERY_EXECUTION_STATUSES = values(
  'PENDING_APPROVAL', 'SCHEDULED', 'RUNNING', 'SUCCEEDED', 'FAILED', 'ESCALATED', 'CANCELLED', 'REJECTED',
);
export type RecoveryExecutionStatus = (typeof RECOVERY_EXECUTION_STATUSES)[number];
/** Statuses covered by the partial unique index ux_recovery_active_incident. */
export const ACTIVE_RECOVERY_STATUSES: readonly RecoveryExecutionStatus[] = ['PENDING_APPROVAL', 'SCHEDULED', 'RUNNING'];

export const RECOVERY_PHASES = values('ACTION', 'VERIFY');
export type RecoveryPhase = (typeof RECOVERY_PHASES)[number];

export const RECOVERY_STEP_STATUSES = values('SUCCEEDED', 'FAILED', 'SKIPPED');
export type RecoveryStepStatus = (typeof RECOVERY_STEP_STATUSES)[number];

export const CHANNEL_TYPES = values('EMAIL', 'SLACK', 'WEBHOOK');
export type ChannelType = (typeof CHANNEL_TYPES)[number];

export const NOTIFICATION_STATUSES = values('PENDING', 'SENDING', 'SENT', 'FAILED', 'SUPPRESSED');
export type NotificationStatus = (typeof NOTIFICATION_STATUSES)[number];

export const NOTIFICATION_EVENT_TYPES = values(
  'INCIDENT_OPENED', 'INCIDENT_RESOLVED', 'INCIDENT_ESCALATED', 'RECOVERY_STARTED', 'RECOVERY_SUCCEEDED', 'TEST',
);
export type NotificationEventType = (typeof NOTIFICATION_EVENT_TYPES)[number];

export const ANNOUNCEMENT_KINDS = values('INCIDENT', 'MAINTENANCE', 'INFO');
export type AnnouncementKind = (typeof ANNOUNCEMENT_KINDS)[number];

export const THEMES = values('dark', 'light', 'system');
export type Theme = (typeof THEMES)[number];
