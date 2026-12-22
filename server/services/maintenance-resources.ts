import { readFile, statfs } from 'node:fs/promises';

import { appConfigDb, auditLogDb, getConnection } from '@/modules/database/index.js';

type Resource = 'cpu' | 'memory' | 'storage';
type Pressure = { count: number; open: boolean };

/** Three consecutive high samples to alert, two low samples to recover. */
export function pressureTransition(previous: Pressure, percent: number | null): Pressure {
  const crossing = percent !== null && (previous.open ? percent <= 85 : percent >= 95);
  const count = crossing ? previous.count + 1 : 0;
  return count >= (previous.open ? 2 : 3) ? { count: 0, open: !previous.open } : { ...previous, count };
}

const counters = new Map<Resource, Pressure>();

function observe(resource: Resource, percent: number | null) {
  const key = 'maintenance_pressure:' + resource;
  const prior = counters.get(resource) ?? { count: 0, open: appConfigDb.getStrict(key) === 'open' };
  const next = pressureTransition(prior, percent);
  if (next.open !== prior.open) {
    getConnection().transaction(() => {
      auditLogDb.recordStrict(`resource_${resource}_${next.open ? 'high' : 'restored'}`, {});
      appConfigDb.set(key, next.open ? 'open' : 'resolved');
    })();
  }
  counters.set(resource, next);
}

let lastSample: {idle: number; total: number} | null = null;

async function sample() {
  const system = await import('@/routes/system.js');
  const [cpu, memory, disk] = await Promise.all([
    readFile('/proc/stat', 'utf8').then(system.parseCpuLine).catch(() => null),
    readFile('/proc/meminfo', 'utf8').then(system.parseMeminfo).catch(() => null),
    statfs(process.cwd()).then(system.storageStatsFromStatfs).catch(() => null),
  ]);
  observe('cpu', cpu && lastSample ? system.cpuPercentFromSamples(lastSample, cpu) : null);
  lastSample = cpu;
  observe('memory', memory?.totalBytes ? 100 * (1 - memory.availableBytes / memory.totalBytes) : null);
  observe('storage', disk?.percent ?? null);
}

/** Sample once per minute, without overlapping work or keeping shutdown alive. */
export function startResourceMonitor() {
  const tick = () => {
    void sample().catch(() => counters.clear()).finally(() => setTimeout(tick, 60_000).unref());
  };
  setTimeout(tick, 60_000).unref();
}
