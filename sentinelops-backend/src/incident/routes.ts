import type { Request } from 'express';
import { INCIDENT_STATUSES, SEVERITIES } from '../db/enums.js';
import { ApiRouter } from '../http/router.js';
import {
  notBlank,
  object,
  optString,
  optUuid,
  parseBody,
  pathUuid,
  queryEnum,
  queryInstant,
  queryInt,
  queryString,
  queryUuid,
  reqEnum,
} from '../http/validation.js';
import type { TenantResolver } from '../security/tenant.js';
import type { IncidentSearch, IncidentService } from './incidentService.js';

export const AssignRequest = object({ assigneeId: optUuid() });
export const CommentRequest = object({ message: notBlank({ max: 4000 }) });
export const StatusRequest = object({
  status: reqEnum(INCIDENT_STATUSES as unknown as ['OPEN', 'ACKNOWLEDGED', 'INVESTIGATING', 'RESOLVED', 'CLOSED']),
  note: optString({ max: 1000 }),
});

function filters(req: Request): IncidentSearch {
  return {
    state: queryString(req, 'state'),
    severity: queryEnum(req, 'severity', SEVERITIES),
    monitorId: queryUuid(req, 'monitorId'),
    from: queryInstant(req, 'from'),
    to: queryInstant(req, 'to'),
    q: queryString(req, 'q'),
  };
}

const FILTER_PARAMS = ['state', 'severity', 'monitorId', 'from', 'to', 'q'];

export function incidentRoutes(service: IncidentService, tenants: TenantResolver) {
  const r = new ApiRouter('Incidents');
  r.get(
    '/api/incidents',
    async (req) => {
      const t = await tenants.require(req, 'VIEWER');
      return service.search(t, filters(req), queryInt(req, 'page', 0), queryInt(req, 'size', 25), queryString(req, 'sort'));
    },
    { tenant: true, query: [...FILTER_PARAMS, 'page', 'size', 'sort'], summary: 'Search incidents. state = active | resolved | all | <STATUS>' },
  );
  r.get(
    '/api/incidents/export',
    async (req, res) => {
      const t = await tenants.require(req, 'VIEWER');
      const csv = await service.exportCsv(t, filters(req));
      res.status(200).set('Content-Disposition', 'attachment; filename="incidents.csv"').type('text/csv').send(csv);
    },
    { tenant: true, query: FILTER_PARAMS, produces: 'text/csv', summary: 'CSV export (max 5000 rows)' },
  );
  r.get('/api/incidents/by-monitor/:monitorId', async (req) => {
    const t = await tenants.require(req, 'VIEWER');
    return service.forMonitor(t, pathUuid(req, 'monitorId'), queryInt(req, 'page', 0), queryInt(req, 'size', 20));
  }, { tenant: true, query: ['page', 'size'] });
  r.get('/api/incidents/:id', async (req) => service.get(await tenants.require(req, 'VIEWER'), pathUuid(req, 'id')), { tenant: true });
  r.post('/api/incidents/:id/acknowledge', async (req) => service.acknowledge(await tenants.require(req, 'MEMBER'), pathUuid(req, 'id')), { tenant: true });
  r.post('/api/incidents/:id/assign', async (req) => {
    const t = await tenants.require(req, 'MEMBER');
    const id = pathUuid(req, 'id');
    return service.assign(t, id, parseBody(AssignRequest, req.body).assigneeId ?? null);
  }, { tenant: true, body: AssignRequest });
  r.post('/api/incidents/:id/comments', async (req) => {
    const t = await tenants.require(req, 'MEMBER');
    const id = pathUuid(req, 'id');
    return service.comment(t, id, parseBody(CommentRequest, req.body).message);
  }, { tenant: true, body: CommentRequest });
  r.post('/api/incidents/:id/status', async (req) => {
    const t = await tenants.require(req, 'MEMBER');
    const id = pathUuid(req, 'id');
    const body = parseBody(StatusRequest, req.body);
    return service.updateStatus(t, id, body.status, body.note);
  }, { tenant: true, body: StatusRequest });
  return r.build();
}
