import { ROLES } from '../db/enums.js';
import { ApiRouter } from '../http/router.js';
import { notBlank, object, optInt, parseBody, pathUuid, reqEnum } from '../http/validation.js';
import { humanUser } from '../security/principal.js';
import type { TenantResolver } from '../security/tenant.js';
import type { OrganizationService } from './organizationService.js';

export const CreateOrganizationRequest = object({ name: notBlank({ min: 2, max: 120 }) });
export const UpdateOrganizationRequest = object({ name: notBlank({ min: 2, max: 120 }), checkRetentionDays: optInt({ min: 1, max: 365 }) });
export const AddMemberRequest = object({ email: notBlank({ email: true }), role: reqEnum(ROLES as unknown as ['VIEWER', 'MEMBER', 'ADMIN']) });
export const UpdateMemberRequest = object({ role: reqEnum(ROLES as unknown as ['VIEWER', 'MEMBER', 'ADMIN']) });
export const CreateApiKeyRequest = object({ name: notBlank({ max: 80 }), role: reqEnum(ROLES as unknown as ['VIEWER', 'MEMBER', 'ADMIN']) });

export function organizationRoutes(service: OrganizationService, tenants: TenantResolver) {
  const r = new ApiRouter('Organizations');
  const id = (req: Parameters<typeof pathUuid>[0]) => pathUuid(req, 'id');

  r.get('/api/organizations', (req) => service.listForUser(humanUser(req).userId), { summary: 'Organizations the current user belongs to' });
  r.post('/api/organizations', (req) => service.create(humanUser(req).userId, parseBody(CreateOrganizationRequest, req.body).name), {
    status: 201,
    body: CreateOrganizationRequest,
  });
  r.post('/api/organizations/invitations/accept', async (req) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const token = typeof body.token === 'string' ? body.token : '';
    return { organizationId: await service.acceptInvitationForUser(token, humanUser(req).userId) };
  });
  r.get('/api/organizations/:id', async (req) => service.get(await tenants.requireFor(req, id(req), 'VIEWER')));
  r.put('/api/organizations/:id', async (req) => {
    const t = await tenants.requireFor(req, id(req), 'ADMIN');
    return service.update(t, parseBody(UpdateOrganizationRequest, req.body));
  }, { body: UpdateOrganizationRequest });
  r.get('/api/organizations/:id/members', async (req) => service.listMembers(await tenants.requireFor(req, id(req), 'VIEWER')));
  r.post('/api/organizations/:id/members', async (req) => {
    const t = await tenants.requireFor(req, id(req), 'ADMIN');
    return service.addMember(t, parseBody(AddMemberRequest, req.body));
  }, { status: 201, body: AddMemberRequest, summary: 'Add an existing user or invite a new one by e-mail' });
  r.put('/api/organizations/:id/members/:memberId', async (req) => {
    const t = await tenants.requireFor(req, id(req), 'ADMIN');
    const memberId = pathUuid(req, 'memberId');
    return service.updateMemberRole(t, memberId, parseBody(UpdateMemberRequest, req.body).role);
  }, { body: UpdateMemberRequest });
  r.delete('/api/organizations/:id/members/:memberId', async (req) => {
    const t = await tenants.requireFor(req, id(req), 'ADMIN');
    await service.removeMember(t, pathUuid(req, 'memberId'));
  }, { status: 204 });
  r.get('/api/organizations/:id/invitations', async (req) => service.listInvitations(await tenants.requireFor(req, id(req), 'ADMIN')));
  r.delete('/api/organizations/:id/invitations/:invitationId', async (req) => {
    const t = await tenants.requireFor(req, id(req), 'ADMIN');
    await service.revokeInvitation(t, pathUuid(req, 'invitationId'));
  }, { status: 204 });
  r.get('/api/organizations/:id/api-keys', async (req) => service.listApiKeys(await tenants.requireFor(req, id(req), 'ADMIN')));
  r.post('/api/organizations/:id/api-keys', async (req) => {
    const t = await tenants.requireFor(req, id(req), 'ADMIN');
    return service.createApiKey(t, parseBody(CreateApiKeyRequest, req.body));
  }, { status: 201, body: CreateApiKeyRequest });
  r.delete('/api/organizations/:id/api-keys/:keyId', async (req) => {
    const t = await tenants.requireFor(req, id(req), 'ADMIN');
    await service.revokeApiKey(t, pathUuid(req, 'keyId'));
  }, { status: 204 });
  return r.build();
}
