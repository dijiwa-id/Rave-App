import type { FastifyInstance } from 'fastify';
import { registerUserExport, type ServiceContext } from '@rave/service-kit';

/** Ekspor data pribadi (UU PDP) — dihimpun IAM di `/v1/me/export`. Kolom rahasia (kunci, hash) sengaja tidak diikutkan. */
export function userExportRoutes(app: FastifyInstance, { db }: ServiceContext) {
  registerUserExport(app, db, {
      invoices: { sql: `SELECT id, purpose, reference_id, amount, status, due_at, paid_at, description, created_at FROM invoices WHERE payer_user_id = $1 ORDER BY created_at DESC` },
      refunds: { sql: `SELECT id, invoice_id, purpose, amount, reason, status, created_at FROM refunds WHERE payer_user_id = $1 ORDER BY created_at DESC` },
      premium_subscription: { sql: `SELECT * FROM premium_subscriptions WHERE user_id = $1` },
      premium_orders: { sql: `SELECT * FROM premium_orders WHERE user_id = $1 ORDER BY created_at DESC` },
      bank_accounts: { sql: `SELECT bank, number_masked, holder, verified_at, updated_at FROM bank_accounts WHERE party_id = $1` },
  });
}
