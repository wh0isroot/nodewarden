import { Env } from './types';
import { AuthService } from './services/auth';
import { StorageService } from './services/storage';
import { errorResponse } from './utils/response';
import { jwtSecretUnsafeReason } from './utils/jwt';
import { isMaintenanceArmed } from './durable/maintenance-gate';

const MAINTENANCE_PATH = '/api/admin/maintenance';
const CONTROL_PATHS = new Map([
  [MAINTENANCE_PATH, 'status'],
  [MAINTENANCE_PATH + '/close', 'close'],
  [MAINTENANCE_PATH + '/open', 'open'],
]);

function runner(env: Env) {
  return env.BACKUP_TRANSFER_RUNNER.get(env.BACKUP_TRANSFER_RUNNER.idFromName('configured-backup-runner'));
}

async function callGate(env: Env, action: string, ticket?: string): Promise<Response> {
  return runner(env).fetch('https://backup-transfer/internal/maintenance/' + action, {
    method: 'POST',
    body: JSON.stringify(ticket ? { ticket } : {}),
    headers: { 'Content-Type': 'application/json' },
  });
}

export function maintenanceUnavailable(): Response {
  return new Response(JSON.stringify({ error: 'Service temporarily unavailable' }), {
    status: 503,
    headers: {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
      'Retry-After': '60',
    },
  });
}

// Control operations must remain reachable while admitting no ordinary requests.
// Authenticate with the existing bearer session, performing no initialization or
// rate-limit writes. Check the current role, not a cached role.
export async function handleMaintenanceControl(request: Request, env: Env): Promise<Response | null> {
  const action = CONTROL_PATHS.get(new URL(request.url).pathname);
  if (!action) return null;
  if (request.method !== (action === 'status' ? 'GET' : 'POST')) return errorResponse('Method not allowed', 405);

  if (jwtSecretUnsafeReason(env)) return maintenanceUnavailable();

  try {
    const verified = await new AuthService(env).verifyAccessTokenWithUser(request.headers.get('Authorization'));
    if (!verified) return errorResponse('Unauthorized', 401);
    const current = await new StorageService(env.DB).getUserById(verified.payload.sub);
    if (!current || current.role !== 'admin' || current.status !== 'active'
      || current.securityStamp !== verified.payload.sstamp) return errorResponse('Forbidden', 403);

    if (!isMaintenanceArmed(env) && action !== 'status') {
      return errorResponse('D1 maintenance is not armed', 409);
    }
    // A manually requested disarmed status can inspect the actual backup
    // lease after the DO code updates, but never certifies general drain.
    const response = await callGate(env, action);
    if (!response.ok) return maintenanceUnavailable();
    const status = await response.json<{
      armed: boolean; closed: boolean; activeRequests: number; backupActive: boolean; idle: boolean;
    }>();
    if (typeof status.armed !== 'boolean' || typeof status.closed !== 'boolean'
      || !Number.isSafeInteger(status.activeRequests) || status.activeRequests < 0
      || typeof status.backupActive !== 'boolean' || typeof status.idle !== 'boolean') {
      return maintenanceUnavailable();
    }
    // A mixed-version Worker/DO can never report migration-ready, even when
    // the DO is closed and idle but the Worker is still disarmed.
    const armed = isMaintenanceArmed(env) && status.armed;
    if (action !== 'status' && !armed) return maintenanceUnavailable();
    return Response.json({
      armed,
      closed: status.closed,
      activeRequests: status.activeRequests,
      backupActive: status.backupActive,
      idle: armed && status.closed && status.activeRequests === 0 && !status.backupActive && status.idle,
    }, { headers: { 'Cache-Control': 'no-store' } });
  } catch {
    return maintenanceUnavailable();
  }
}

// The release awaits actual completion of D1-touching work. A canceled
// invocation may leave a ticket; maintenance must then fail closed.
export async function withMaintenanceAdmission<T>(env: Env, work: () => Promise<T>): Promise<T | null> {
  // Steady state must not depend on the maintenance DO or add per-request calls.
  if (!isMaintenanceArmed(env)) return work();
  const ticket = crypto.randomUUID();
  try {
    const admitted = await callGate(env, 'admit', ticket);
    if (!admitted.ok) return null;
  } catch {
    return null;
  }
  try {
    return await work();
  } finally {
    try {
      const released = await callGate(env, 'release', ticket);
      if (!released.ok) console.error('Maintenance admission release failed');
    } catch {
      console.error('Maintenance admission release failed');
    }
  }
}
