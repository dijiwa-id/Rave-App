import { AsyncLocalStorage } from 'node:async_hooks';

/** Konteks permintaan (request_id) yang mengalir lewat async — dipakai callService agar id sama sampai service hilir. */
const als = new AsyncLocalStorage<{ requestId: string }>();

export const runWithRequestId = <T>(requestId: string, fn: () => T): T => als.run({ requestId }, fn);
export const currentRequestId = (): string | undefined => als.getStore()?.requestId;
