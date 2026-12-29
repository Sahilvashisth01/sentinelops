-- Baseline: the former Flyway V1__core_schema.sql of the Java edition, verbatim, wrapped in an explicit
-- transaction. Prisma Migrate does not wrap migration files in a transaction itself, so every migration in
-- this project starts with BEGIN and ends with COMMIT: a failing statement then leaves no partial schema.
BEGIN;

-- =====================================================================
-- SentinelOps core schema. PostgreSQL is the source of truth for all
-- persistent state. Redis only holds coordination / cache data.
-- =====================================================================

CREATE TABLE users (
    id                  UUID PRIMARY KEY,
    email               VARCHAR(320) NOT NULL,
    password_hash       VARCHAR(100) NOT NULL,
    full_name           VARCHAR(120) NOT NULL,
    email_verified      BOOLEAN      NOT NULL DEFAULT FALSE,
    email_verify_token_hash VARCHAR(64),
    password_reset_token_hash VARCHAR(64),
    password_reset_expires_at TIMESTAMPTZ,
    theme               VARCHAR(10)  NOT NULL DEFAULT 'dark',
    notify_email        BOOLEAN      NOT NULL DEFAULT TRUE,
    notify_in_app       BOOLEAN      NOT NULL DEFAULT TRUE,
    last_login_at       TIMESTAMPTZ,
    created_at          TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at          TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX ux_users_email ON users (lower(email));

CREATE TABLE organizations (
    id                    UUID PRIMARY KEY,
    name                  VARCHAR(120) NOT NULL,
    slug                  VARCHAR(80)  NOT NULL UNIQUE,
    check_retention_days  INT          NOT NULL DEFAULT 30 CHECK (check_retention_days BETWEEN 1 AND 365),
    incident_seq          BIGINT       NOT NULL DEFAULT 0,
    created_by            UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at            TIMESTAMPTZ  NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ  NOT NULL DEFAULT now()
);

CREATE TABLE organization_members (
    id               UUID PRIMARY KEY,
    organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role             VARCHAR(16) NOT NULL CHECK (role IN ('ADMIN','MEMBER','VIEWER')),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ux_org_member UNIQUE (organization_id, user_id)
);
CREATE INDEX ix_org_members_user ON organization_members (user_id);

CREATE TABLE organization_invitations (
    id               UUID PRIMARY KEY,
    organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    email            VARCHAR(320) NOT NULL,
    role             VARCHAR(16)  NOT NULL CHECK (role IN ('ADMIN','MEMBER','VIEWER')),
    token_hash       VARCHAR(64)  NOT NULL UNIQUE,
    invited_by       UUID REFERENCES users(id) ON DELETE SET NULL,
    status           VARCHAR(16)  NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','ACCEPTED','REVOKED')),
    expires_at       TIMESTAMPTZ  NOT NULL,
    created_at       TIMESTAMPTZ  NOT NULL DEFAULT now()
);
CREATE INDEX ix_invitations_org ON organization_invitations (organization_id, status);
CREATE INDEX ix_invitations_email ON organization_invitations (lower(email), status);

CREATE TABLE refresh_tokens (
    id            UUID PRIMARY KEY,
    user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash    VARCHAR(64) NOT NULL UNIQUE,
    family_id     UUID NOT NULL,
    expires_at    TIMESTAMPTZ NOT NULL,
    revoked_at    TIMESTAMPTZ,
    replaced_by   UUID,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    user_agent    VARCHAR(255),
    ip_address    VARCHAR(64)
);
CREATE INDEX ix_refresh_tokens_user ON refresh_tokens (user_id);
CREATE INDEX ix_refresh_tokens_family ON refresh_tokens (family_id);

CREATE TABLE api_keys (
    id               UUID PRIMARY KEY,
    organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name             VARCHAR(80) NOT NULL,
    prefix           VARCHAR(16) NOT NULL,
    key_hash         VARCHAR(64) NOT NULL UNIQUE,
    role             VARCHAR(16) NOT NULL CHECK (role IN ('ADMIN','MEMBER','VIEWER')),
    created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
    last_used_at     TIMESTAMPTZ,
    revoked_at       TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ix_api_keys_org ON api_keys (organization_id);

-- ---------------------------------------------------------------------
-- Recovery policies (referenced by monitors)
-- ---------------------------------------------------------------------
CREATE TABLE recovery_policies (
    id                       UUID PRIMARY KEY,
    organization_id          UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name                     VARCHAR(120) NOT NULL,
    description              VARCHAR(500),
    enabled                  BOOLEAN NOT NULL DEFAULT TRUE,
    min_severity             VARCHAR(16) NOT NULL DEFAULT 'MAJOR' CHECK (min_severity IN ('INFO','WARNING','MAJOR','CRITICAL')),
    actions                  VARCHAR(255) NOT NULL,            -- ordered, comma separated allowlisted action types
    initial_delay_seconds    INT NOT NULL DEFAULT 10 CHECK (initial_delay_seconds BETWEEN 0 AND 3600),
    max_attempts             INT NOT NULL DEFAULT 3 CHECK (max_attempts BETWEEN 1 AND 10),
    backoff_base_seconds     INT NOT NULL DEFAULT 10 CHECK (backoff_base_seconds BETWEEN 1 AND 3600),
    backoff_multiplier       NUMERIC(4,2) NOT NULL DEFAULT 2.0 CHECK (backoff_multiplier BETWEEN 1 AND 10),
    max_backoff_seconds      INT NOT NULL DEFAULT 300 CHECK (max_backoff_seconds BETWEEN 1 AND 86400),
    cooldown_seconds         INT NOT NULL DEFAULT 600 CHECK (cooldown_seconds BETWEEN 0 AND 86400),
    action_timeout_seconds   INT NOT NULL DEFAULT 10 CHECK (action_timeout_seconds BETWEEN 1 AND 60),
    verification_checks      INT NOT NULL DEFAULT 2 CHECK (verification_checks BETWEEN 1 AND 10),
    verification_delay_seconds INT NOT NULL DEFAULT 5 CHECK (verification_delay_seconds BETWEEN 0 AND 600),
    requires_approval        BOOLEAN NOT NULL DEFAULT FALSE,
    webhook_url              VARCHAR(2048),
    webhook_secret_enc       TEXT,
    webhook_idempotent       BOOLEAN NOT NULL DEFAULT FALSE,
    escalate_on_failure      BOOLEAN NOT NULL DEFAULT TRUE,
    created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ux_recovery_policy_name UNIQUE (organization_id, name)
);

-- ---------------------------------------------------------------------
-- Monitors
-- ---------------------------------------------------------------------
CREATE TABLE monitors (
    id                         UUID PRIMARY KEY,
    organization_id            UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name                       VARCHAR(120) NOT NULL,
    description                VARCHAR(1000),
    url                        VARCHAR(2048) NOT NULL,
    http_method                VARCHAR(8)  NOT NULL DEFAULT 'GET' CHECK (http_method IN ('GET','HEAD','POST')),
    post_is_safe               BOOLEAN NOT NULL DEFAULT FALSE,
    expected_status_codes      VARCHAR(255) NOT NULL DEFAULT '200-299',
    request_headers_enc        TEXT,          -- AES-GCM encrypted JSON object
    request_body               TEXT,
    auth_type                  VARCHAR(16) NOT NULL DEFAULT 'NONE' CHECK (auth_type IN ('NONE','BEARER','BASIC','API_KEY','CUSTOM_HEADERS')),
    auth_config_enc            TEXT,          -- AES-GCM encrypted JSON
    check_interval_seconds     INT NOT NULL DEFAULT 60 CHECK (check_interval_seconds BETWEEN 10 AND 86400),
    timeout_ms                 INT NOT NULL DEFAULT 10000 CHECK (timeout_ms BETWEEN 500 AND 30000),
    expected_body_contains     VARCHAR(500),
    expected_json_path         VARCHAR(255),
    expected_json_value        VARCHAR(255),
    max_response_time_ms       INT NOT NULL DEFAULT 2000 CHECK (max_response_time_ms BETWEEN 50 AND 60000),
    retry_count                INT NOT NULL DEFAULT 0 CHECK (retry_count BETWEEN 0 AND 3),
    retry_delay_ms             INT NOT NULL DEFAULT 1000 CHECK (retry_delay_ms BETWEEN 0 AND 10000),
    follow_redirects           BOOLEAN NOT NULL DEFAULT FALSE,
    region                     VARCHAR(32) NOT NULL DEFAULT 'default',
    failure_threshold          INT NOT NULL DEFAULT 3 CHECK (failure_threshold BETWEEN 1 AND 20),
    recovery_threshold         INT NOT NULL DEFAULT 2 CHECK (recovery_threshold BETWEEN 1 AND 20),
    degraded_threshold         INT NOT NULL DEFAULT 3 CHECK (degraded_threshold BETWEEN 1 AND 20),
    recovery_policy_id         UUID REFERENCES recovery_policies(id) ON DELETE SET NULL,
    active                     BOOLEAN NOT NULL DEFAULT TRUE,
    status                     VARCHAR(16) NOT NULL DEFAULT 'PENDING' CHECK (status IN ('UP','DEGRADED','DOWN','PAUSED','PENDING')),
    flapping                   BOOLEAN NOT NULL DEFAULT FALSE,
    consecutive_failures       INT NOT NULL DEFAULT 0,
    consecutive_successes      INT NOT NULL DEFAULT 0,
    consecutive_slow           INT NOT NULL DEFAULT 0,
    first_failure_at           TIMESTAMPTZ,
    last_failure_type          VARCHAR(32),
    last_checked_at            TIMESTAMPTZ,
    last_response_time_ms      INT,
    last_status_code           INT,
    last_status_change_at      TIMESTAMPTZ,
    next_check_at              TIMESTAMPTZ,
    version                    BIGINT NOT NULL DEFAULT 0,
    created_by                 UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ux_monitor_name UNIQUE (organization_id, name)
);
CREATE INDEX ix_monitors_org_status ON monitors (organization_id, status);
CREATE INDEX ix_monitors_due ON monitors (next_check_at) WHERE active = TRUE;

-- High-volume check results. execution_id is deterministic per scheduled slot,
-- making persistence idempotent under at-least-once job delivery.
CREATE TABLE monitor_checks (
    id                 BIGSERIAL PRIMARY KEY,
    execution_id       VARCHAR(80) NOT NULL,
    monitor_id         UUID NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    organization_id    UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    started_at         TIMESTAMPTZ NOT NULL,
    completed_at       TIMESTAMPTZ NOT NULL,
    duration_ms        INT NOT NULL,
    response_time_ms   INT,
    http_status        INT,
    response_size      BIGINT,
    result             VARCHAR(16) NOT NULL CHECK (result IN ('SUCCESS','DEGRADED','FAILURE')),
    failure_type       VARCHAR(32),
    error_message      VARCHAR(500),
    worker_id          VARCHAR(80) NOT NULL,
    region             VARCHAR(32) NOT NULL,
    retry_count        INT NOT NULL DEFAULT 0,
    check_kind         VARCHAR(16) NOT NULL DEFAULT 'SCHEDULED' CHECK (check_kind IN ('SCHEDULED','MANUAL','VERIFICATION')),
    CONSTRAINT ux_monitor_checks_execution UNIQUE (execution_id)
);
CREATE INDEX ix_checks_monitor_time ON monitor_checks (monitor_id, started_at DESC);
CREATE INDEX ix_checks_org_time ON monitor_checks (organization_id, started_at DESC);

-- Hourly rollups so long-range analytics never scan raw checks.
CREATE TABLE monitor_check_rollups (
    monitor_id         UUID NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    organization_id    UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    bucket_start       TIMESTAMPTZ NOT NULL,
    total_checks       INT NOT NULL,
    successful_checks  INT NOT NULL,
    degraded_checks    INT NOT NULL,
    failed_checks      INT NOT NULL,
    avg_response_ms    DOUBLE PRECISION,
    p50_response_ms    DOUBLE PRECISION,
    p95_response_ms    DOUBLE PRECISION,
    p99_response_ms    DOUBLE PRECISION,
    max_response_ms    INT,
    PRIMARY KEY (monitor_id, bucket_start)
);
CREATE INDEX ix_rollups_org_time ON monitor_check_rollups (organization_id, bucket_start);

CREATE TABLE maintenance_windows (
    id               UUID PRIMARY KEY,
    organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    monitor_id       UUID REFERENCES monitors(id) ON DELETE CASCADE,   -- NULL = all monitors of the org
    title            VARCHAR(160) NOT NULL,
    starts_at        TIMESTAMPTZ NOT NULL,
    ends_at          TIMESTAMPTZ NOT NULL,
    created_by       UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (ends_at > starts_at)
);
CREATE INDEX ix_maintenance_org_time ON maintenance_windows (organization_id, starts_at, ends_at);

-- ---------------------------------------------------------------------
-- Incidents
-- ---------------------------------------------------------------------
CREATE TABLE incidents (
    id                   UUID PRIMARY KEY,
    organization_id      UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    monitor_id           UUID NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    number               BIGINT NOT NULL,
    title                VARCHAR(255) NOT NULL,
    description          VARCHAR(2000),
    severity             VARCHAR(16) NOT NULL CHECK (severity IN ('INFO','WARNING','MAJOR','CRITICAL')),
    status               VARCHAR(16) NOT NULL CHECK (status IN ('OPEN','ACKNOWLEDGED','INVESTIGATING','RESOLVED','CLOSED')),
    kind                 VARCHAR(16) NOT NULL DEFAULT 'DOWN' CHECK (kind IN ('DOWN','DEGRADED')),
    failure_type         VARCHAR(32),
    root_cause_category  VARCHAR(32),
    first_failure_at     TIMESTAMPTZ NOT NULL,
    first_detected_at    TIMESTAMPTZ NOT NULL,
    last_detected_at     TIMESTAMPTZ NOT NULL,
    acknowledged_at      TIMESTAMPTZ,
    acknowledged_by      UUID REFERENCES users(id) ON DELETE SET NULL,
    assignee_id          UUID REFERENCES users(id) ON DELETE SET NULL,
    resolved_at          TIMESTAMPTZ,
    closed_at            TIMESTAMPTZ,
    failed_checks        INT NOT NULL DEFAULT 0,
    recovery_action      VARCHAR(255),
    recovery_outcome     VARCHAR(32),
    resolution_note      VARCHAR(1000),
    created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ux_incident_number UNIQUE (organization_id, number)
);
-- Incident deduplication at the database level: at most one active incident per monitor.
CREATE UNIQUE INDEX ux_incidents_active_monitor ON incidents (monitor_id)
    WHERE status IN ('OPEN','ACKNOWLEDGED','INVESTIGATING');
CREATE INDEX ix_incidents_org_status ON incidents (organization_id, status, first_detected_at DESC);
CREATE INDEX ix_incidents_org_time ON incidents (organization_id, first_detected_at DESC);
CREATE INDEX ix_incidents_monitor ON incidents (monitor_id, first_detected_at DESC);

CREATE TABLE incident_events (
    id               UUID PRIMARY KEY,
    incident_id      UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    type             VARCHAR(32) NOT NULL,
    message          VARCHAR(4000) NOT NULL,
    actor_id         UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ix_incident_events_incident ON incident_events (incident_id, created_at);

-- ---------------------------------------------------------------------
-- Recovery executions
-- ---------------------------------------------------------------------
CREATE TABLE recovery_executions (
    id               UUID PRIMARY KEY,
    organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    incident_id      UUID NOT NULL REFERENCES incidents(id) ON DELETE CASCADE,
    monitor_id       UUID NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    policy_id        UUID REFERENCES recovery_policies(id) ON DELETE SET NULL,
    status           VARCHAR(20) NOT NULL CHECK (status IN ('PENDING_APPROVAL','SCHEDULED','RUNNING','SUCCEEDED','FAILED','ESCALATED','CANCELLED','REJECTED')),
    phase            VARCHAR(16) NOT NULL DEFAULT 'ACTION' CHECK (phase IN ('ACTION','VERIFY')),
    attempt          INT NOT NULL DEFAULT 0,
    max_attempts     INT NOT NULL,
    next_run_at      TIMESTAMPTZ,
    lease_until      TIMESTAMPTZ,
    started_at       TIMESTAMPTZ,
    finished_at      TIMESTAMPTZ,
    approved_by      UUID REFERENCES users(id) ON DELETE SET NULL,
    outcome_message  VARCHAR(1000),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- At most one in-flight recovery per incident (duplicate recovery prevention).
CREATE UNIQUE INDEX ux_recovery_active_incident ON recovery_executions (incident_id)
    WHERE status IN ('PENDING_APPROVAL','SCHEDULED','RUNNING');
CREATE INDEX ix_recovery_due ON recovery_executions (next_run_at) WHERE status IN ('SCHEDULED','RUNNING');
CREATE INDEX ix_recovery_org_time ON recovery_executions (organization_id, created_at DESC);

CREATE TABLE recovery_steps (
    id               UUID PRIMARY KEY,
    execution_id     UUID NOT NULL REFERENCES recovery_executions(id) ON DELETE CASCADE,
    attempt          INT NOT NULL,
    action           VARCHAR(32) NOT NULL,
    status           VARCHAR(16) NOT NULL CHECK (status IN ('SUCCEEDED','FAILED','SKIPPED')),
    detail           VARCHAR(1000),
    duration_ms      INT,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ix_recovery_steps_exec ON recovery_steps (execution_id, created_at);

-- ---------------------------------------------------------------------
-- Notifications
-- ---------------------------------------------------------------------
CREATE TABLE notification_channels (
    id               UUID PRIMARY KEY,
    organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    name             VARCHAR(120) NOT NULL,
    type             VARCHAR(16) NOT NULL CHECK (type IN ('EMAIL','SLACK','WEBHOOK')),
    config_enc       TEXT NOT NULL,            -- encrypted JSON (addresses / webhook URL / signing secret)
    config_hint      VARCHAR(255),             -- non-secret display hint, e.g. "hooks.slack.com/…/XYZ"
    min_severity     VARCHAR(16) NOT NULL DEFAULT 'WARNING' CHECK (min_severity IN ('INFO','WARNING','MAJOR','CRITICAL')),
    monitor_ids      TEXT,                     -- NULL = all monitors, else comma separated ids (routing)
    notify_on_open   BOOLEAN NOT NULL DEFAULT TRUE,
    notify_on_resolve BOOLEAN NOT NULL DEFAULT TRUE,
    notify_on_escalation BOOLEAN NOT NULL DEFAULT TRUE,
    cooldown_seconds INT NOT NULL DEFAULT 300 CHECK (cooldown_seconds BETWEEN 0 AND 86400),
    enabled          BOOLEAN NOT NULL DEFAULT TRUE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ux_channel_name UNIQUE (organization_id, name)
);

CREATE TABLE notification_events (
    id               UUID PRIMARY KEY,
    organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    channel_id       UUID REFERENCES notification_channels(id) ON DELETE CASCADE,
    incident_id      UUID REFERENCES incidents(id) ON DELETE CASCADE,
    monitor_id       UUID REFERENCES monitors(id) ON DELETE CASCADE,
    event_type       VARCHAR(32) NOT NULL,
    dedup_key        VARCHAR(200) NOT NULL,
    subject          VARCHAR(255) NOT NULL,
    body             VARCHAR(4000) NOT NULL,
    severity         VARCHAR(16),
    status           VARCHAR(16) NOT NULL CHECK (status IN ('PENDING','SENDING','SENT','FAILED','SUPPRESSED')),
    attempts         INT NOT NULL DEFAULT 0,
    max_attempts     INT NOT NULL DEFAULT 5,
    next_attempt_at  TIMESTAMPTZ,
    last_error       VARCHAR(500),
    sent_at          TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT ux_notification_dedup UNIQUE (dedup_key)
);
CREATE INDEX ix_notification_due ON notification_events (next_attempt_at) WHERE status IN ('PENDING','FAILED');
CREATE INDEX ix_notification_org_time ON notification_events (organization_id, created_at DESC);

CREATE TABLE in_app_notifications (
    id               UUID PRIMARY KEY,
    organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    user_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    title            VARCHAR(255) NOT NULL,
    body             VARCHAR(1000) NOT NULL,
    severity         VARCHAR(16),
    link             VARCHAR(255),
    read_at          TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ix_inapp_user ON in_app_notifications (user_id, organization_id, created_at DESC);

-- ---------------------------------------------------------------------
-- Status pages
-- ---------------------------------------------------------------------
CREATE TABLE status_pages (
    id               UUID PRIMARY KEY,
    organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    slug             VARCHAR(80) NOT NULL UNIQUE,
    title            VARCHAR(120) NOT NULL,
    description      VARCHAR(1000),
    published        BOOLEAN NOT NULL DEFAULT TRUE,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ix_status_pages_org ON status_pages (organization_id);

CREATE TABLE status_page_monitors (
    status_page_id   UUID NOT NULL REFERENCES status_pages(id) ON DELETE CASCADE,
    monitor_id       UUID NOT NULL REFERENCES monitors(id) ON DELETE CASCADE,
    display_name     VARCHAR(120) NOT NULL,
    position         INT NOT NULL DEFAULT 0,
    PRIMARY KEY (status_page_id, monitor_id)
);

CREATE TABLE status_page_announcements (
    id               UUID PRIMARY KEY,
    status_page_id   UUID NOT NULL REFERENCES status_pages(id) ON DELETE CASCADE,
    organization_id  UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
    kind             VARCHAR(16) NOT NULL CHECK (kind IN ('INCIDENT','MAINTENANCE','INFO')),
    title            VARCHAR(160) NOT NULL,
    body             VARCHAR(2000) NOT NULL,
    starts_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
    ends_at          TIMESTAMPTZ,
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ix_announcements_page ON status_page_announcements (status_page_id, starts_at DESC);

-- ---------------------------------------------------------------------
-- Audit log
-- ---------------------------------------------------------------------
CREATE TABLE audit_logs (
    id               BIGSERIAL PRIMARY KEY,
    organization_id  UUID REFERENCES organizations(id) ON DELETE CASCADE,
    actor_id         UUID REFERENCES users(id) ON DELETE SET NULL,
    actor_label      VARCHAR(320),
    action           VARCHAR(64) NOT NULL,
    resource_type    VARCHAR(32) NOT NULL,
    resource_id      VARCHAR(64),
    details          VARCHAR(2000),
    ip_address       VARCHAR(64),
    correlation_id   VARCHAR(64),
    created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ix_audit_org_time ON audit_logs (organization_id, created_at DESC);
CREATE INDEX ix_audit_org_action ON audit_logs (organization_id, action, created_at DESC);

COMMIT;
