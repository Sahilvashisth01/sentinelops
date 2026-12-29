import { randomUUID } from 'node:crypto';
import type { Db, Tx } from '../config/prisma.js';
import { ApiException } from '../common/errors.js';
import type { AuditService } from '../audit/auditService.js';
import type { Tenant } from '../security/principal.js';

const DAY_MS = 86_400_000;

/** True while an org-wide or monitor-specific maintenance window covers `at` (alerts and incidents are suppressed). */
export async function isInMaintenance(db: Db | Tx, orgId: string, monitorId: string, at: Date): Promise<boolean> {
  const n = await db.maintenanceWindow.count({
    where: { organizationId: orgId, OR: [{ monitorId: null }, { monitorId }], startsAt: { lte: at }, endsAt: { gt: at } },
  });
  return n > 0;
}

const isActiveWindow = (w: { startsAt: Date; endsAt: Date }, now: number) => w.startsAt.getTime() <= now && w.endsAt.getTime() > now;

export class MaintenanceService {
  constructor(
    private readonly prisma: Db,
    private readonly audit: AuditService,
  ) {}

  async list(t: Tenant) {
    const [windows, monitors] = await Promise.all([
      this.prisma.maintenanceWindow.findMany({ where: { organizationId: t.orgId }, orderBy: { startsAt: 'desc' } }),
      this.prisma.monitor.findMany({ where: { organizationId: t.orgId }, select: { id: true, name: true } }),
    ]);
    const names = new Map(monitors.map((m) => [m.id, m.name]));
    const now = Date.now();
    return windows.map((w) => ({
      id: w.id,
      monitorId: w.monitorId,
      monitorName: w.monitorId === null ? null : (names.get(w.monitorId) ?? null),
      title: w.title,
      startsAt: w.startsAt,
      endsAt: w.endsAt,
      active: isActiveWindow(w, now),
    }));
  }

  async create(t: Tenant, req: { title: string; monitorId?: string | null; startsAt: Date; endsAt: Date }) {
    if (req.endsAt.getTime() <= req.startsAt.getTime()) throw ApiException.badRequest('endsAt must be after startsAt');
    if (Math.trunc((req.endsAt.getTime() - req.startsAt.getTime()) / DAY_MS) > 30) {
      throw ApiException.badRequest('Maintenance windows may not exceed 30 days');
    }
    return this.prisma.$transaction(async (tx) => {
      let monitorName: string | null = null;
      if (req.monitorId != null) {
        const m = await tx.monitor.findFirst({ where: { id: req.monitorId, organizationId: t.orgId }, select: { name: true } });
        if (!m) throw ApiException.badRequest('Monitor not found');
        monitorName = m.name;
      }
      const w = await tx.maintenanceWindow.create({
        data: {
          id: randomUUID(),
          organizationId: t.orgId,
          monitorId: req.monitorId ?? null,
          title: req.title.trim(),
          startsAt: req.startsAt,
          endsAt: req.endsAt,
          createdBy: t.userId,
          createdAt: new Date(),
        },
      });
      await this.audit.record(t, 'MAINTENANCE_SCHEDULED', 'MAINTENANCE', w.id, `${w.title} ${w.startsAt.toISOString()} - ${w.endsAt.toISOString()}`, tx);
      return { id: w.id, monitorId: w.monitorId, monitorName, title: w.title, startsAt: w.startsAt, endsAt: w.endsAt, active: isActiveWindow(w, Date.now()) };
    });
  }

  async delete(t: Tenant, id: string) {
    await this.prisma.$transaction(async (tx) => {
      const w = await tx.maintenanceWindow.findFirst({ where: { id, organizationId: t.orgId } });
      if (!w) throw ApiException.notFound('Maintenance window');
      await tx.maintenanceWindow.delete({ where: { id } });
      await this.audit.record(t, 'MAINTENANCE_DELETED', 'MAINTENANCE', id, w.title, tx);
    });
  }
}
