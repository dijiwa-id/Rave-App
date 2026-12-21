import type { FastifyRequest } from 'fastify';
import { scrubUrl } from './scrub.js';

/**
 * Serializer pino bersama (service-kit & gateway). Sama dengan serializer `req` bawaan Fastify (method, url, host, remoteAddress,
 * remotePort) kecuali `url` yang dibersihkan: query berisi token/kode/email tidak boleh masuk log (#37, ADR-0007).
 * Header, cookie, dan body tidak pernah dicatat oleh logger bawaan; jangan menambahkannya di sini.
 */
export const logSerializers = {
  req(req: FastifyRequest) {
    return {
      method: req.method,
      url: scrubUrl(req.url),
      host: req.host,
      remoteAddress: req.ip,
      remotePort: req.socket ? req.socket.remotePort : undefined,
    };
  },
};
