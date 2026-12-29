import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';

/** Stable id of this process, recorded on every check it executes (host-<8 random hex>). */
export class WorkerIdentity {
  readonly id: string;

  constructor(readonly region: string) {
    let host = 'node';
    try {
      host = hostname() || 'node';
    } catch {
      /* keep default */
    }
    this.id = `${host.slice(0, 40)}-${randomUUID().slice(0, 8)}`;
  }
}
