import { describe, expect, it } from 'vitest';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { emptyPage, mockApi, monitorFixture, renderApp, testUser, ORG_ID } from './utils';

const overview = {
  totalMonitors: 4, up: 2, degraded: 1, down: 1, paused: 0, pending: 0, openIncidents: 1, uptime24h: 0.98765, avgLatency24h: 143,
  failedChecks24h: 17, totalChecks24h: 1200,
  recovery: { total: 3, succeeded: 2, failed: 1, escalated: 0, active: 0, successRate: 0.6667, avgAttempts: 1.3, avgDurationSeconds: 42 },
  recentIncidents: [], recentChecks: [], monitorNames: {},
};
const series = { range: { from: '', to: '', bucketSeconds: 900, source: 'raw' }, summary: { totalChecks: 0, successful: 0, degraded: 0, failed: 0, uptime: null, errorRate: null, downtimeSeconds: 0, avg: null, p50: null, p95: null, p99: null, max: null }, series: [] };

describe('authentication and routing', () => {
  it('redirects anonymous users from protected routes to the login page', async () => {
    mockApi({}, { authenticated: false });
    renderApp('/monitors');
    expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.queryByText('Monitors')).not.toBeInTheDocument();
  });

  it('logs in against the API and lands on the dashboard', async () => {
    const calls = mockApi({
      'POST /api/auth/login': ({ body }) => {
        const b = body as { email: string; password: string };
        return b.password === 'CorrectHorse12'
          ? { body: { accessToken: 'fresh', expiresIn: 900, user: testUser, defaultOrganizationId: ORG_ID } }
          : { status: 401, body: { code: 'UNAUTHORIZED', message: 'Invalid e-mail or password' } };
      },
      'GET /api/analytics/overview': () => ({ body: overview }),
      'GET /api/analytics/uptime': () => ({ body: series }),
      'GET /api/analytics/latency': () => ({ body: series }),
    }, { authenticated: false });
    renderApp('/login');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('E-mail'), 'ada@example.com');
    await user.type(screen.getByLabelText('Password'), 'wrong');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Invalid e-mail or password')).toBeInTheDocument();

    await user.clear(screen.getByLabelText('Password'));
    await user.type(screen.getByLabelText('Password'), 'CorrectHorse12');
    await user.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByRole('heading', { name: 'Overview' })).toBeInTheDocument();
    const overviewCall = calls.find((c) => c.path.startsWith('/api/analytics/overview'))!;
    expect(overviewCall.headers.Authorization).toBe('Bearer fresh');
    expect(overviewCall.headers['X-Organization-Id']).toBe(ORG_ID);
  });

  it('validates the registration form before calling the API', async () => {
    const calls = mockApi({}, { authenticated: false });
    renderApp('/register');
    const user = userEvent.setup();
    await user.type(await screen.findByLabelText('Work e-mail'), 'not-an-email');
    await user.type(screen.getByLabelText('Password'), 'short');
    await user.click(screen.getByRole('button', { name: 'Create account' }));
    expect(await screen.findByText('Enter a valid e-mail')).toBeInTheDocument();
    expect(screen.getByText('At least 10 characters')).toBeInTheDocument();
    expect(calls.some((c) => c.path === '/api/auth/register')).toBe(false);
  });
});

describe('dashboard', () => {
  it('renders metrics from the analytics API', async () => {
    mockApi({
      'GET /api/analytics/overview': () => ({ body: overview }),
      'GET /api/analytics/uptime': () => ({ body: series }),
      'GET /api/analytics/latency': () => ({ body: series }),
    });
    renderApp('/');
    const stats = await screen.findByTestId('overview-stats');
    expect(within(stats).getByText('98.765%')).toBeInTheDocument();
    expect(within(stats).getByText('143 ms')).toBeInTheDocument();
    expect(within(stats).getByText('17')).toBeInTheDocument();
  });

  it('shows an error state with retry when the API fails', async () => {
    let fail = true;
    mockApi({
      'GET /api/analytics/overview': () => (fail ? { status: 500, body: { code: 'INTERNAL_ERROR', message: 'Database unavailable' } } : { body: overview }),
      'GET /api/analytics/uptime': () => ({ body: series }),
      'GET /api/analytics/latency': () => ({ body: series }),
    });
    renderApp('/');
    expect(await screen.findByText('Database unavailable')).toBeInTheDocument();
    fail = false;
    await userEvent.setup().click(screen.getByRole('button', { name: /retry/i }));
    expect(await screen.findByTestId('overview-stats')).toBeInTheDocument();
  });

  it('shows loading placeholders while data is in flight', async () => {
    mockApi({ 'GET /api/monitors': () => 'pending' });
    renderApp('/monitors');
    expect(await screen.findByLabelText('Loading')).toHaveAttribute('aria-busy', 'true');
  });
});

describe('monitors', () => {
  it('validates and creates a monitor, then opens its detail page', async () => {
    const calls = mockApi({
      'GET /api/recovery/policies': () => ({ body: [] }),
      'POST /api/monitors': ({ body }) => ({ status: 201, body: { ...monitorFixture, ...(body as object), id: monitorFixture.id } }),
      'GET /api/monitors/33333333-3333-3333-3333-333333333333': () => ({ body: monitorFixture }),
      'GET /api/monitors/33333333-3333-3333-3333-333333333333/checks': () => ({ body: emptyPage }),
      'GET /api/incidents/by-monitor/33333333-3333-3333-3333-333333333333': () => ({ body: emptyPage }),
      'GET /api/analytics/uptime': () => ({ body: series }),
      'GET /api/analytics/latency': () => ({ body: series }),
    });
    renderApp('/monitors/new');
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: /create monitor/i }));
    expect(await screen.findAllByRole('alert')).not.toHaveLength(0);
    expect(calls.some((c) => c.method === 'POST' && c.path === '/api/monitors')).toBe(false);

    await user.type(screen.getByLabelText('Monitor name'), 'Payments API');
    await user.clear(screen.getByLabelText('URL')); // prefilled with https://
    await user.type(screen.getByLabelText('URL'), 'https://api.example.com/health');
    await user.click(screen.getByRole('button', { name: /create monitor/i }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path === '/api/monitors')).toBe(true));
    const sent = calls.find((c) => c.method === 'POST' && c.path === '/api/monitors')!.body as Record<string, unknown>;
    expect(sent).toMatchObject({ name: 'Payments API', url: 'https://api.example.com/health', httpMethod: 'GET' });
    expect(await screen.findByRole('heading', { name: 'Payments API' })).toBeInTheDocument();
  });

  it('edits an existing monitor with PUT', async () => {
    const calls = mockApi({
      'GET /api/recovery/policies': () => ({ body: [] }),
      'GET /api/monitors/33333333-3333-3333-3333-333333333333': () => ({ body: monitorFixture }),
      'PUT /api/monitors/33333333-3333-3333-3333-333333333333': ({ body }) => ({ body: { ...monitorFixture, ...(body as object) } }),
      'GET /api/monitors/33333333-3333-3333-3333-333333333333/checks': () => ({ body: emptyPage }),
      'GET /api/incidents/by-monitor/33333333-3333-3333-3333-333333333333': () => ({ body: emptyPage }),
      'GET /api/analytics/uptime': () => ({ body: series }),
      'GET /api/analytics/latency': () => ({ body: series }),
    });
    renderApp(`/monitors/${monitorFixture.id}/edit`);
    const user = userEvent.setup();
    const name = await screen.findByLabelText('Monitor name');
    await waitFor(() => expect(name).toHaveValue('Payments API'));
    await user.clear(name);
    await user.type(name, 'Payments API v2');
    await user.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    expect((calls.find((c) => c.method === 'PUT')!.body as { name: string }).name).toBe('Payments API v2');
  });

  it('hides write actions from viewers', async () => {
    mockApi({
      'GET /api/monitors': () => ({ body: { ...emptyPage, content: [{ ...monitorFixture, uptime24h: 1 }], totalElements: 1, totalPages: 1 } }),
    }, { role: 'VIEWER' });
    renderApp('/monitors');
    expect(await screen.findByText('Payments API')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /new monitor/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /actions for payments api/i })).not.toBeInTheDocument();
  });
});

describe('incidents', () => {
  const incident = {
    id: '44444444-4444-4444-4444-444444444444', number: 7, monitorId: monitorFixture.id, monitorName: 'Payments API',
    title: 'Payments API is down', severity: 'MAJOR', status: 'OPEN', kind: 'DOWN', failureType: 'HTTP_5XX',
    rootCauseCategory: 'APPLICATION', firstFailureAt: '2026-12-18T10:00:00Z', firstDetectedAt: '2026-12-18T10:00:30Z',
    lastDetectedAt: '2026-12-18T10:01:00Z', resolvedAt: null, durationSeconds: 60, failedChecks: 3, assigneeId: null,
    assigneeName: null, recoveryOutcome: null,
  };
  it('acknowledges an open incident', async () => {
    let status = 'OPEN';
    const detail = () => ({ incident: { ...incident, status }, description: 'HTTP 503', recoveryAction: null, resolutionNote: null,
      acknowledgedAt: status === 'OPEN' ? null : '2026-12-18T10:02:00Z', acknowledgedByName: status === 'OPEN' ? null : 'Ada Lovelace',
      timeline: [{ id: 't1', type: 'CREATED', message: 'Incident opened after 3 consecutive failed checks', actorId: null, actorName: null, createdAt: '2026-12-18T10:00:30Z' }] });
    const calls = mockApi({
      'GET /api/incidents/44444444-4444-4444-4444-444444444444': () => ({ body: detail() }),
      'POST /api/incidents/44444444-4444-4444-4444-444444444444/acknowledge': () => { status = 'ACKNOWLEDGED'; return { body: detail() }; },
      'GET /api/recovery/executions/by-incident/44444444-4444-4444-4444-444444444444': () => ({ body: [] }),
      'GET /api/organizations/11111111-1111-1111-1111-111111111111/members': () => ({ body: [] }),
    });
    renderApp(`/incidents/${incident.id}`);
    expect(await screen.findByText('Incident opened after 3 consecutive failed checks')).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: /acknowledge/i }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/acknowledge'))).toBe(true));
    expect(await screen.findByText('ACKNOWLEDGED')).toBeInTheDocument();
  });
});
