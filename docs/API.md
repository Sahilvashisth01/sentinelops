# SentinelOps REST API reference

Generated from the live OpenAPI document (`docs/openapi.json`, served at `/v3/api-docs`; interactive Swagger UI at `/swagger-ui.html`).

## Conventions

- **Authentication:** `Authorization: Bearer <access token>` (from `/api/auth/login`, 15 min TTL) or `X-API-Key: so_...` for automation. The refresh token is an HttpOnly cookie (`so_refresh`, path `/api/auth`) that rotates on every `/api/auth/refresh`.
- **Tenant:** organization-scoped endpoints require `X-Organization-Id: <uuid>`; membership and role are verified on every request (403 if not a member).
- **Roles:** `VIEWER` < `MEMBER` < `ADMIN`. Reads need VIEWER; monitor/incident/maintenance writes need MEMBER; team, recovery policies, alert channels, status pages, deletes and settings need ADMIN.
- **Pagination:** `page` (0-based), `size` (max 100), `sort=field,asc|desc` (allow-listed fields). Responses: `{content, page, size, totalElements, totalPages}`.
- **Errors:** `{timestamp, status, code, message, path, correlationId, errors?[]}`. Codes: `VALIDATION_FAILED` (400), `UNAUTHORIZED` (401), `FORBIDDEN` (403), `NOT_FOUND` (404; also returned for other tenants' resources), `CONFLICT` (409), `RATE_LIMITED` (429, with `Retry-After`).
- **Correlation:** every response carries `X-Correlation-Id` (send your own to trace a request through logs).

## Endpoints

### Analytics

| Method | Path | Description | Query parameters |
|---|---|---|---|
| `GET` | `/api/analytics/incidents` | Incident frequency, MTTD (first failure -> detection) and MTTR (first failure -> resolution) | `range`, `from`, `to`, `monitorId` |
| `GET` | `/api/analytics/latency` | latency | `range`, `from`, `to`, `monitorId` |
| `GET` | `/api/analytics/monitors` | monitors | `range`, `from`, `to` |
| `GET` | `/api/analytics/overview` | overview |  |
| `GET` | `/api/analytics/recovery` | recovery | `range`, `from`, `to` |
| `GET` | `/api/analytics/uptime` | Uptime = (successful + degraded) / total scheduled checks. range = 1h | 24h | 7d | 30d | custom | `range`, `from`, `to`, `monitorId` |

### Audit

| Method | Path | Description | Query parameters |
|---|---|---|---|
| `GET` | `/api/audit-logs` | list_5 | `action`, `resourceType`, `from`, `to`, `q`, `page`, `size` |

### Authentication

| Method | Path | Description | Query parameters |
|---|---|---|---|
| `POST` | `/api/auth/change-password` | changePassword |  |
| `POST` | `/api/auth/forgot-password` | forgotPassword |  |
| `POST` | `/api/auth/login` | login |  |
| `POST` | `/api/auth/logout` | logout |  |
| `GET` | `/api/auth/me` | me |  |
| `PUT` | `/api/auth/me` | updateProfile |  |
| `POST` | `/api/auth/refresh` | Rotate the refresh token (cookie or body) and issue a new access token |  |
| `POST` | `/api/auth/register` | Register a user, optionally creating an organization or accepting an invitation |  |
| `POST` | `/api/auth/resend-verification` | resendVerification |  |
| `POST` | `/api/auth/reset-password` | resetPassword |  |
| `POST` | `/api/auth/verify-email` | verifyEmail |  |

### Incidents

| Method | Path | Description | Query parameters |
|---|---|---|---|
| `GET` | `/api/incidents` | Search incidents. state = active | resolved | all | <STATUS> | `state`, `severity`, `monitorId`, `from`, `to`, `q`, `page`, `size`, `sort` |
| `GET` | `/api/incidents/by-monitor/{monitorId}` | forMonitor | `page`, `size` |
| `GET` | `/api/incidents/export` | export | `state`, `severity`, `monitorId`, `from`, `to`, `q` |
| `GET` | `/api/incidents/{id}` | get_3 |  |
| `POST` | `/api/incidents/{id}/acknowledge` | acknowledge |  |
| `POST` | `/api/incidents/{id}/assign` | assign |  |
| `POST` | `/api/incidents/{id}/comments` | comment |  |
| `POST` | `/api/incidents/{id}/status` | status |  |

### Maintenance windows

| Method | Path | Description | Query parameters |
|---|---|---|---|
| `GET` | `/api/maintenance-windows` | list_3 |  |
| `POST` | `/api/maintenance-windows` | create_5 |  |
| `DELETE` | `/api/maintenance-windows/{id}` | delete_4 |  |

### Monitors

| Method | Path | Description | Query parameters |
|---|---|---|---|
| `GET` | `/api/monitors` | list_2 | `q`, `status`, `page`, `size`, `sort` |
| `POST` | `/api/monitors` | create_4 |  |
| `POST` | `/api/monitors/bulk/pause` | bulkPause |  |
| `POST` | `/api/monitors/bulk/resume` | bulkResume |  |
| `POST` | `/api/monitors/test` | Test an unsaved monitor configuration | `existingId` |
| `GET` | `/api/monitors/{id}` | get_2 |  |
| `PUT` | `/api/monitors/{id}` | update_4 |  |
| `DELETE` | `/api/monitors/{id}` | delete_3 |  |
| `GET` | `/api/monitors/{id}/checks` | checks | `page`, `size` |
| `POST` | `/api/monitors/{id}/duplicate` | duplicate |  |
| `POST` | `/api/monitors/{id}/pause` | pause |  |
| `POST` | `/api/monitors/{id}/resume` | resume |  |
| `POST` | `/api/monitors/{id}/test` | Run a check immediately |  |

### Notifications

| Method | Path | Description | Query parameters |
|---|---|---|---|
| `GET` | `/api/notifications/channels` | channels |  |
| `POST` | `/api/notifications/channels` | create_3 |  |
| `PUT` | `/api/notifications/channels/{id}` | update_3 |  |
| `DELETE` | `/api/notifications/channels/{id}` | delete_2 |  |
| `POST` | `/api/notifications/channels/{id}/test` | test |  |
| `GET` | `/api/notifications/deliveries` | deliveries | `channelId`, `status`, `page`, `size` |
| `POST` | `/api/notifications/deliveries/{id}/retry` | retry |  |
| `GET` | `/api/notifications/inbox` | inbox | `size` |
| `POST` | `/api/notifications/inbox/read-all` | readAll |  |
| `POST` | `/api/notifications/inbox/{id}/read` | read |  |

### Organizations

| Method | Path | Description | Query parameters |
|---|---|---|---|
| `GET` | `/api/organizations` | Organizations the current user belongs to |  |
| `POST` | `/api/organizations` | create_2 |  |
| `POST` | `/api/organizations/invitations/accept` | acceptInvitation |  |
| `GET` | `/api/organizations/{id}` | get_1 |  |
| `PUT` | `/api/organizations/{id}` | update_2 |  |
| `GET` | `/api/organizations/{id}/api-keys` | apiKeys |  |
| `POST` | `/api/organizations/{id}/api-keys` | createApiKey |  |
| `DELETE` | `/api/organizations/{id}/api-keys/{keyId}` | revokeApiKey |  |
| `GET` | `/api/organizations/{id}/invitations` | invitations |  |
| `DELETE` | `/api/organizations/{id}/invitations/{invitationId}` | revokeInvitation |  |
| `GET` | `/api/organizations/{id}/members` | members |  |
| `POST` | `/api/organizations/{id}/members` | Add an existing user or invite a new one by e-mail |  |
| `PUT` | `/api/organizations/{id}/members/{memberId}` | updateMember |  |
| `DELETE` | `/api/organizations/{id}/members/{memberId}` | removeMember |  |

### Public status

| Method | Path | Description | Query parameters |
|---|---|---|---|
| `GET` | `/api/public/status/{slug}` | status_1 |  |

### Recovery

| Method | Path | Description | Query parameters |
|---|---|---|---|
| `GET` | `/api/recovery/executions` | executions | `status`, `policyId`, `monitorId`, `page`, `size` |
| `GET` | `/api/recovery/executions/by-incident/{incidentId}` | forIncident |  |
| `POST` | `/api/recovery/executions/{id}/approve` | approve |  |
| `POST` | `/api/recovery/executions/{id}/reject` | reject |  |
| `GET` | `/api/recovery/policies` | policies |  |
| `POST` | `/api/recovery/policies` | create_1 |  |
| `GET` | `/api/recovery/policies/{id}` | policy |  |
| `PUT` | `/api/recovery/policies/{id}` | update_1 |  |
| `DELETE` | `/api/recovery/policies/{id}` | delete_1 |  |
| `GET` | `/api/recovery/stats` | stats | `days` |

### Status pages

| Method | Path | Description | Query parameters |
|---|---|---|---|
| `GET` | `/api/status-pages` | list |  |
| `POST` | `/api/status-pages` | create |  |
| `GET` | `/api/status-pages/{id}` | get |  |
| `PUT` | `/api/status-pages/{id}` | update |  |
| `DELETE` | `/api/status-pages/{id}` | delete |  |
| `POST` | `/api/status-pages/{id}/announcements` | announce |  |
| `DELETE` | `/api/status-pages/{id}/announcements/{announcementId}` | deleteAnnouncement |  |
