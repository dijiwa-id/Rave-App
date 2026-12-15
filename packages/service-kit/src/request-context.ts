import { AsyncLocalStorage } from 'node:async_hooks';

/** Konteks permintaan (request_id) yang mengalir lewat async — dipakai callService agar id sama sampai service hilir. */
const als = new AsyncLocalStorage<{ requestId: string }>();

export const runWithRequestId = <T>(requestId: string, fn: () => T): T => als.run({ requestId }, fn);
export const currentRequestId = (): string | undefined => als.getStore()?.requestId;

/**
 * Pembuat request id bersama (service & gateway): id masuk dari klien/proxy hanya dipakai bila wajar
 * (cegah log injection / id raksasa), selain itu UUID baru.
 */
export const genRequestId = (req: { headers: Record<string, unknown> }): string => {
  const id = req.headers['x-request-id'];
  return typeof id === 'string' && /^[\w.:-]{1,80}$/.test(id) ? id : crypto.randomUUID();
};
