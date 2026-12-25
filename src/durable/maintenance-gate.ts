import type { Env } from '../types';

export function isMaintenanceArmed(env: Env): boolean {
  return env.D1_MAINTENANCE_ARMED === 'true';
}

export const MAINTENANCE_CLOSED_KEY = 'maintenance.closed.v1';
export const BACKUP_JOB_STATE_KEY = 'backup.job.state.v1';

const ACTIVE_COUNT_KEY = 'maintenance.active-count.v1';
const REQUEST_PREFIX = 'maintenance.request.v1:';

export class MaintenanceGate {
  constructor(private readonly storage: DurableObjectStorage) {}

  async admit(ticket: string): Promise<boolean> {
    return this.storage.transaction(async (txn) => {
      if (await txn.get<boolean>(MAINTENANCE_CLOSED_KEY)) return false;
      const key = REQUEST_PREFIX + ticket;
      if (await txn.get<boolean>(key)) return true;
      const count = (await txn.get<number>(ACTIVE_COUNT_KEY)) || 0;
      await txn.put(key, true);
      await txn.put(ACTIVE_COUNT_KEY, count + 1);
      return true;
    });
  }

  async release(ticket: string): Promise<void> {
    await this.storage.transaction(async (txn) => {
      const key = REQUEST_PREFIX + ticket;
      if (!(await txn.get<boolean>(key))) return;
      const count = await txn.get<number>(ACTIVE_COUNT_KEY);
      if (!count || count < 1) throw new Error('Maintenance ticket count inconsistent');
      await txn.delete(key);
      if (count === 1) await txn.delete(ACTIVE_COUNT_KEY);
      else await txn.put(ACTIVE_COUNT_KEY, count - 1);
    });
  }

  async setClosed(closed: boolean): Promise<void> {
    if (closed) await this.storage.put(MAINTENANCE_CLOSED_KEY, true);
    else await this.storage.delete(MAINTENANCE_CLOSED_KEY);
  }

  // An unresolved lease is deliberately not considered idle when its TTL passes.
  // The running job may still be waiting on I/O, including in another isolate.
  async status(hasActiveBackupJob: boolean) {
    return this.storage.transaction(async (txn) => {
      const closed = (await txn.get<boolean>(MAINTENANCE_CLOSED_KEY)) === true;
      const activeRequests = (await txn.get<number>(ACTIVE_COUNT_KEY)) || 0;
      const unresolvedBackupLease = !!(await txn.get(BACKUP_JOB_STATE_KEY));
      return {
        closed,
        activeRequests,
        backupActive: hasActiveBackupJob || unresolvedBackupLease,
        idle: closed && activeRequests === 0 && !hasActiveBackupJob && !unresolvedBackupLease,
      };
    });
  }
}
