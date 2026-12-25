import { test } from 'node:test';
import assert from 'node:assert/strict';
import { handleMaintenanceControl, withMaintenanceAdmission } from '../src/maintenance';
import { createJWT } from '../src/utils/jwt';
import type { Env } from '../src/types';
import { BACKUP_JOB_STATE_KEY, MaintenanceGate } from '../src/durable/maintenance-gate';

class MemoryStorage {
  private data = new Map<string, unknown>();
  private tail: Promise<unknown> = Promise.resolve();
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.tail.then(work);
    this.tail = result.catch(() => undefined);
    return result;
  }
  get<T>(key: string) { return this.serial(async () => this.data.get(key) as T | undefined); }
  put(key: string, value: unknown) { return this.serial(async () => { this.data.set(key, value); }); }
  delete(key: string) { return this.serial(async () => this.data.delete(key)); }
  transaction<T>(work: (txn: DurableObjectTransaction) => Promise<T>) {
    return this.serial(async () => {
      const txn = {
        get: async (key: string) => this.data.get(key),
        put: async (key: string, value: unknown) => { this.data.set(key, value); },
        delete: async (key: string) => this.data.delete(key),
      };
      return work(txn as unknown as DurableObjectTransaction);
    });
  }
  asDurableStorage() { return this as unknown as DurableObjectStorage; }
}

test('close atomically fences new work, waits until every admitted ticket releases', async () => {
  const storage = new MemoryStorage();
  const gate = new MaintenanceGate(storage.asDurableStorage());
  assert.deepEqual(await gate.status(false), {
    closed: false, activeRequests: 0, backupActive: false, idle: false,
  });
  assert.equal(await gate.admit('request-a'), true);
  assert.equal(await gate.admit('request-a'), true);
  assert.equal(await gate.admit('request-b'), true);
  await gate.setClosed(true);
  assert.equal(await gate.admit('late-request'), false);
  assert.equal((await gate.status(false)).idle, false);
  await gate.release('request-a');
  await gate.release('request-a');
  assert.equal((await gate.status(false)).activeRequests, 1);
  await gate.release('request-b');
  assert.equal((await gate.status(false)).idle, true);
  await gate.setClosed(false);
  assert.equal(await gate.admit('new-request'), true);
});

test('unknown/expired job lease and live job prevent idle even after object instance recreation', async () => {
  const storage = new MemoryStorage();
  let gate = new MaintenanceGate(storage.asDurableStorage());
  await gate.setClosed(true);
  await storage.put(BACKUP_JOB_STATE_KEY, { expiresAtMs: 0 });
  gate = new MaintenanceGate(storage.asDurableStorage());
  assert.deepEqual(await gate.status(false), {
    closed: true, activeRequests: 0, backupActive: true, idle: false,
  });
  await storage.delete(BACKUP_JOB_STATE_KEY);
  assert.equal((await gate.status(true)).idle, false);
  assert.equal((await gate.status(false)).idle, true);
});

test('closed latch persists and an abandoned ticket is never interpreted as idle', async () => {
  const storage = new MemoryStorage();
  const first = new MaintenanceGate(storage.asDurableStorage());
  await first.admit('unresolved');
  await first.setClosed(true);
  const restarted = new MaintenanceGate(storage.asDurableStorage());
  assert.equal(await restarted.admit('new'), false);
  assert.deepEqual(await restarted.status(false), {
    closed: true, activeRequests: 1, backupActive: false, idle: false,
  });
});

function controlTestEnv(gate: MaintenanceGate) {
  let role = 'admin';
  const userId = 'maintenance-test-user';
  const secret = 'maintenance-fixture-signing-key-only';
  let forwards = 0;
  let forcedDoArmed: boolean | undefined;
  const env = {
    JWT_SECRET: secret,
    D1_MAINTENANCE_ARMED: 'true',
    DB: {
      prepare() {
        return {
          bind() { return this; },
          async first() {
            return {
              id: userId, email: 'fixture@example.test', name: 'Fixture', security_stamp: 'stamp',
              role, status: 'active', created_at: '', updated_at: '',
            };
          },
        };
      },
    },
    BACKUP_TRANSFER_RUNNER: {
      idFromName() { return 'configured-backup-runner'; },
      get() {
        return {
          async fetch(input: string, init: RequestInit) {
            forwards++;
            const req = new Request(input, init);
            const action = new URL(req.url).pathname.split('/').pop();
            if (action === 'admit') {
              const { ticket } = await req.json() as { ticket: string };
              return new Response(null, { status: await gate.admit(ticket) ? 204 : 503 });
            }
            if (action === 'release') {
              const { ticket } = await req.json() as { ticket: string };
              await gate.release(ticket);
              return new Response(null, { status: 204 });
            }
            if (action === 'close' || action === 'open') await gate.setClosed(action === 'close');
            const armed = forcedDoArmed ?? (env.D1_MAINTENANCE_ARMED === 'true');
            const status = await gate.status(false);
            return Response.json({ armed, ...status, idle: armed && status.idle });
          },
        };
      },
    },
  } as unknown as Env;
  return {
    env,
    token: () => createJWT({ sub: userId, email: 'fixture@example.test', name: 'Fixture', sstamp: 'stamp' }, secret),
    demote: () => { role = 'user'; },
    forceDoArmed: (armed: boolean) => { forcedDoArmed = armed; },
    forwards: () => forwards,
  };
}

test('admin controls require an active administrator (fresh role), not a cached credential', async () => {
  const gate = new MaintenanceGate(new MemoryStorage().asDurableStorage());
  const fixture = controlTestEnv(gate);
  const url = 'https://vault.example.test/api/admin/maintenance';
  const weak = await handleMaintenanceControl(
    new Request(url + '/close', { method: 'POST' }), { ...fixture.env, JWT_SECRET: 'weak' },
  );
  assert.equal(weak?.status, 503);
  assert.equal(fixture.forwards(), 0);
  const denied = await handleMaintenanceControl(new Request(url + '/close', { method: 'POST' }), fixture.env);
  assert.equal(denied?.status, 401);
  assert.equal(fixture.forwards(), 0);
  const headers = { Authorization: 'Bearer ' + await fixture.token() };
  const closed = await handleMaintenanceControl(new Request(url + '/close', { method: 'POST', headers }), fixture.env);
  assert.equal(closed?.status, 200);
  assert.equal((await closed?.json() as { idle: boolean }).idle, true);
  fixture.demote();
  const forbidden = await handleMaintenanceControl(new Request(url + '/open', { method: 'POST', headers }), fixture.env);
  assert.equal(forbidden?.status, 403);
  assert.equal((await gate.status(false)).closed, true);
});

test('request wrapper holds ticket until actual work completes and denies work after close', async () => {
  const gate = new MaintenanceGate(new MemoryStorage().asDurableStorage());
  const { env } = controlTestEnv(gate);
  let finish!: () => void;
  let started!: () => void;
  const began = new Promise<void>((resolve) => { started = resolve; });
  const barrier = new Promise<void>((resolve) => { finish = resolve; });
  const request = withMaintenanceAdmission(env, async () => {
    started();
    await barrier;
    return 'complete';
  });
  await began;
  await gate.setClosed(true);
  assert.equal((await gate.status(false)).idle, false);
  assert.equal(await withMaintenanceAdmission(env, async () => { throw new Error('must not run'); }), null);
  finish();
  assert.equal(await request, 'complete');
  assert.equal((await gate.status(false)).idle, true);
  await gate.setClosed(false);
  await assert.rejects(withMaintenanceAdmission(env, async () => { throw new Error('fixture failure'); }));
  assert.equal((await gate.status(false)).activeRequests, 0);
});

test('unarmed backend never calls the DO and manual status cannot report idle or close', async () => {
  const gate = new MaintenanceGate(new MemoryStorage().asDurableStorage());
  const fixture = controlTestEnv(gate);
  const env = fixture.env;
  env.D1_MAINTENANCE_ARMED = undefined;
  const url = 'https://vault.example.test/api/admin/maintenance';
  const headers = { Authorization: 'Bearer ' + await fixture.token() };
  assert.equal(await withMaintenanceAdmission(env, async () => 'normal'), 'normal');
  assert.equal(fixture.forwards(), 0);
  const status = await handleMaintenanceControl(new Request(url, { headers }), env);
  assert.deepEqual(await status?.json(), {
    armed: false, closed: false, activeRequests: 0, backupActive: false, idle: false,
  });
  const close = await handleMaintenanceControl(new Request(url + '/close', { method: 'POST', headers }), env);
  assert.equal(close?.status, 409);
  assert.equal(fixture.forwards(), 1);
  await gate.setClosed(true);
  fixture.forceDoArmed(true);
  const mixed = await handleMaintenanceControl(new Request(url, { headers }), env);
  assert.deepEqual(await mixed?.json(), {
    armed: false, closed: true, activeRequests: 0, backupActive: false, idle: false,
  });
});
