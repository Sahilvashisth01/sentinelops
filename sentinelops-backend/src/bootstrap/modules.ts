import type { RequestHandler, Router } from 'express';
import { AnalyticsQueries } from '../analytics/queries.js';
import { AnalyticsService } from '../analytics/analyticsService.js';
import { analyticsRoutes } from '../analytics/routes.js';
import { AuditService } from '../audit/auditService.js';
import { auditRoutes } from '../audit/routes.js';
import { AccountMailer } from '../auth/accountMailer.js';
import { AuthService } from '../auth/authService.js';
import { PasswordHasher } from '../auth/passwords.js';
import { authRoutes } from '../auth/routes.js';
import { docsRouter } from '../docs/openapi.js';
import { IncidentService } from '../incident/incidentService.js';
import { incidentRoutes } from '../incident/routes.js';
import { MaintenanceService } from '../maintenance/maintenance.js';
import { maintenanceRoutes } from '../maintenance/routes.js';
import { MonitorSecrets } from '../monitor/monitorSecrets.js';
import { MonitorService } from '../monitor/monitorService.js';
import { monitorRoutes } from '../monitor/routes.js';
import { SmtpMailSender, type MailSender } from '../notification/mailer.js';
import { NotificationService } from '../notification/notificationService.js';
import { notificationRoutes } from '../notification/routes.js';
import { OrganizationService } from '../organization/organizationService.js';
import { organizationRoutes } from '../organization/routes.js';
import { EventPublisher } from '../realtime/eventPublisher.js';
import { RecoveryService } from '../recovery/recoveryService.js';
import { recoveryRoutes } from '../recovery/routes.js';
import { authenticate, authorize } from '../security/authenticate.js';
import { JwtService } from '../security/jwt.js';
import { CachedAnalyticsQueries } from '../analytics/cachedQueries.js';
import { SessionRevocations } from '../security/sessionRevocations.js';
import { LoginThrottle } from '../security/loginThrottle.js';
import { RateLimiter, rateLimit } from '../security/rateLimiter.js';
import { SsrfGuard } from '../security/ssrf.js';
import { MembershipLookup, TenantResolver } from '../security/tenant.js';
import { StatusPageService } from '../statuspage/statusPageService.js';
import { CheckRunner } from '../monitoring/checkRunner.js';
import { DetectionEngine, type IncidentLifecycle } from '../monitoring/detectionEngine.js';
import { IncidentEngine } from '../incident/incidentLifecycle.js';
import { ChannelSenders } from '../notification/channelSenders.js';
import { NotificationEngine } from '../notification/notificationEngine.js';
import { RecoveryRunner, DEFAULT_RECOVERY_OPTIONS, type RecoveryRunnerOptions } from '../recovery/recoveryRunner.js';
import { MaintenanceJobs } from '../analytics/maintenanceJobs.js';
import { MonitorTester } from '../monitoring/monitorTester.js';
import { monitorTestRoutes } from '../monitoring/routes.js';
import { SafeHttpClient, type HostLookup } from '../monitoring/safeHttpClient.js';
import { JobQueue } from '../scheduler/jobQueue.js';
import { MonitorScheduler } from '../scheduler/monitorScheduler.js';
import { MonitoringWorker } from '../worker/monitoringWorker.js';
import { createBlockingRedis } from '../config/redis.js';
import { publicStatusRoutes, statusPageRoutes } from '../statuspage/routes.js';
import { pathUuid } from '../http/validation.js';
import type { AppContext } from './context.js';

/** Every application service, wired explicitly (the composition root of the modular monolith). */
export interface Modules {
  jwt: JwtService;
  revocations: SessionRevocations;
  ssrf: SsrfGuard;
  memberships: MembershipLookup;
  tenants: TenantResolver;
  audit: AuditService;
  events: EventPublisher;
  mail: MailSender;
  accountMailer: AccountMailer;
  passwords: PasswordHasher;
  organizations: OrganizationService;
  auth: AuthService;
  secrets: MonitorSecrets;
  analyticsQueries: AnalyticsQueries;
  monitors: MonitorService;
  recovery: RecoveryService;
  incidents: IncidentService;
  notifications: NotificationService;
  analytics: AnalyticsService;
  statusPages: StatusPageService;
  maintenance: MaintenanceService;
  httpClient: SafeHttpClient;
  checkRunner: CheckRunner;
  detection: DetectionEngine;
  tester: MonitorTester;
  jobQueue: JobQueue;
  scheduler: MonitorScheduler;
  senders: ChannelSenders;
  alerts: NotificationEngine;
  incidentEngine: IncidentEngine;
  recoveryRunner: RecoveryRunner;
  maintenanceJobs: MaintenanceJobs;
  /** Created on first use: owns a dedicated blocking Redis connection. */
  worker(): MonitoringWorker;
}

export interface ModuleOverrides {
  mail?: MailSender;
  passwords?: PasswordHasher;
  /** Test hook: DNS resolution used by the monitoring HTTP client (e.g. to simulate rebinding). */
  dns?: HostLookup;
  /** Test hook: replaces the incident lifecycle the detection engine calls (e.g. a spy). */
  incidentLifecycle?: IncidentLifecycle;
  /** Test hook: recovery runner timing (capacity, lease, polling, verification spacing). */
  recovery?: Partial<RecoveryRunnerOptions>;
}

export function createModules(ctx: AppContext, overrides: ModuleOverrides = {}): Modules {
  const { config, prisma, redis, crypto } = ctx;
  const jwt = new JwtService(config.security.jwtSecret, config.security.accessTokenTtlMs);
  const ssrf = new SsrfGuard(config.ssrf.allowedPorts, config.ssrf.allowedHosts, config.ssrf.blockedHosts);
  const memberships = new MembershipLookup(prisma, redis);
  const revocations = new SessionRevocations(redis, jwt.accessTtlSeconds());
  const tenants = new TenantResolver(memberships);
  const audit = new AuditService(prisma);
  const events = new EventPublisher(redis, config.realtime.replayLimit);
  const mail = overrides.mail ?? new SmtpMailSender(config.mail);
  if (mail instanceof SmtpMailSender) ctx.lifecycle.onStop('smtp', () => mail.close());
  const accountMailer = new AccountMailer(mail, config.publicBaseUrl);
  const passwords = overrides.passwords ?? new PasswordHasher(12);
  const organizations = new OrganizationService(prisma, memberships, audit, accountMailer, config.security.exposeDevTokens);
  const auth = new AuthService(prisma, passwords, jwt, organizations, memberships, audit, accountMailer, {
    refreshTokenTtlMs: config.security.refreshTokenTtlMs,
    exposeDevTokens: config.security.exposeDevTokens,
  }, revocations, config.rateLimit.enabled ? new LoginThrottle(redis, config.security.loginMaxFailures, config.security.loginLockoutSeconds) : undefined);
  const secrets = new MonitorSecrets(crypto);
  const analyticsQueries = config.analyticsCacheSeconds > 0 ? new CachedAnalyticsQueries(prisma, redis, config.analyticsCacheSeconds) : new AnalyticsQueries(prisma);
  const monitors = new MonitorService(prisma, secrets, ssrf, audit, analyticsQueries, events);
  const recovery = new RecoveryService(prisma, crypto, ssrf, audit, events);
  const incidents = new IncidentService(prisma, memberships, recovery, audit, events);
  const notifications = new NotificationService(prisma, crypto, ssrf, audit);
  const analytics = new AnalyticsService(prisma, analyticsQueries, incidents, recovery);
  const statusPages = new StatusPageService(prisma, redis, analyticsQueries, audit, config.publicBaseUrl);
  const maintenance = new MaintenanceService(prisma, audit);

  const httpClient = new SafeHttpClient(ssrf, config.monitoring.connectTimeoutMs, config.monitoring.maxResponseBytes, config.ssrf.maxRedirects, overrides.dns);
  ctx.lifecycle.onStop('probe-http', () => httpClient.close());
  const checkRunner = new CheckRunner(httpClient, secrets, ctx.metrics);
  const senders = new ChannelSenders(mail, httpClient, config.notifications.fromAddress, config.publicBaseUrl);
  const alerts = new NotificationEngine(prisma, notifications, senders, ctx.breakers, audit, events, ctx.metrics);
  const incidentEngine = new IncidentEngine(prisma, incidents, alerts, recovery, audit, events);
  const detection = new DetectionEngine(prisma, events, overrides.incidentLifecycle ?? incidentEngine, config.monitoring);
  const recoveryRunner = new RecoveryRunner(
    prisma,
    incidentEngine,
    detection,
    checkRunner,
    httpClient,
    crypto,
    ctx.breakers,
    ctx.lock,
    events,
    ctx.identity.id,
    { ...DEFAULT_RECOVERY_OPTIONS, capacity: config.recoveryMaxConcurrent, ...overrides.recovery },
    ctx.metrics,
  );
  const maintenanceJobs = new MaintenanceJobs(prisma, analyticsQueries, ctx.lock);
  const tester = new MonitorTester(prisma, monitors, checkRunner, audit, ctx.identity.id);
  const jobQueue = new JobQueue(redis);
  const scheduler = new MonitorScheduler(prisma, jobQueue, ctx.lock, config.monitoring, ctx.metrics);
  let worker: MonitoringWorker | null = null;
  const getWorker = () => {
    if (!worker) {
      const blocking = createBlockingRedis(config.redis, 'worker-queue');
      ctx.lifecycle.onStop('worker-queue-redis', () => blocking.disconnect());
      worker = new MonitoringWorker(prisma, new JobQueue(redis, blocking), checkRunner, detection, ctx.lock, ctx.identity, config.monitoring, ctx.metrics);
    }
    return worker;
  };
  return {
    httpClient,
    checkRunner,
    detection,
    tester,
    jobQueue,
    scheduler,
    senders,
    alerts,
    incidentEngine,
    recoveryRunner,
    maintenanceJobs,
    worker: getWorker,
    jwt,
    revocations,
    ssrf,
    memberships,
    tenants,
    audit,
    events,
    mail,
    accountMailer,
    passwords,
    organizations,
    auth,
    secrets,
    analyticsQueries,
    monitors,
    recovery,
    incidents,
    notifications,
    analytics,
    statusPages,
    maintenance,
  };
}

/** Authentication, rate limiting and access rules for the HTTP API. */
export function securityHandlers(ctx: AppContext, m: Modules): RequestHandler[] {
  return [authenticate(m.jwt, ctx.prisma, m.revocations), rateLimit(new RateLimiter(ctx.redis), ctx.config.rateLimit), authorize];
}

/** REST routers of every module (order matters only for overlapping literal paths, handled inside each module). */
export function apiRouters(ctx: AppContext, m: Modules): Router[] {
  const routers: Router[] = [
    authRoutes(m.auth),
    organizationRoutes(m.organizations, m.tenants),
    auditRoutes(ctx.prisma, m.tenants),
    monitorRoutes(m.monitors, m.tenants, (r) => monitorTestRoutes(r, m.tester, m.tenants)).build(),
    maintenanceRoutes(m.maintenance, m.tenants),
    incidentRoutes(m.incidents, m.tenants),
    recoveryRoutes(m.recovery, m.tenants),
    notificationRoutes(m.notifications, m.tenants, (r) =>
      r.post('/api/notifications/channels/:id/test', async (req) => m.alerts.test(await m.tenants.require(req, 'MEMBER'), pathUuid(req, 'id')), {
        tenant: true,
      }),
    ).build(),
    analyticsRoutes(m.analytics, m.tenants),
    statusPageRoutes(m.statusPages, m.tenants),
    publicStatusRoutes(m.statusPages),
  ];
  if (ctx.config.security.swaggerEnabled) routers.push(docsRouter());
  return routers;
}

/**
 * Starts the background engines for this process role: the scheduler (and dead-worker reaper) in API processes,
 * the monitoring worker in worker processes. Both stop gracefully through the lifecycle before Redis/PostgreSQL close.
 */
export async function startBackground(ctx: AppContext, m: Modules): Promise<void> {
  const { config } = ctx;
  if (config.runsApi) {
    m.scheduler.start(ctx.lifecycle);
    m.alerts.start(ctx.lifecycle, config.notifications.pollIntervalMs);
    m.maintenanceJobs.start(ctx.lifecycle, config.retention.rollupIntervalMs, config.retention.cleanupIntervalMs);
  }
  if (config.runsWorker) {
    const worker = m.worker();
    await worker.start();
    ctx.lifecycle.onStop('monitoring-worker', () => worker.stop());
    m.recoveryRunner.start(ctx.lifecycle);
  }
  ctx.health.register('workers', async () => {
    const details: Record<string, unknown> = { role: ctx.config.role };
    try {
      details.queueDepth = await m.jobQueue.pendingSize();
      details.registeredWorkers = (await m.jobQueue.registeredWorkers()).length;
    } catch {
      details.queue = 'unavailable';
    }
    if (!ctx.config.runsWorker) return { status: 'UP', details };
    const w = m.worker();
    details.activeChecks = w.activeChecks;
    details.activeRecoveries = m.recoveryRunner.activeExecutions;
    details.lastHeartbeat = w.lastHeartbeat?.toISOString() ?? null;
    const stale = w.lastHeartbeat === null || Date.now() - w.lastHeartbeat.getTime() > 30_000;
    return { status: !w.isRunning || stale ? 'DOWN' : 'UP', details };
  });
}
