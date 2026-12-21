import { createService, config } from '@rave/service-kit';
import { completeEventsJob, consumers, expireJob, refundCancelledJob } from './consumers.js';
import { feedRoutes } from './feed.js';
import { reportRoutes } from './reports.js';
import { insightRoutes } from './insights.js';
import { routes } from './routes.js';
import { admitJob, purgeJob } from './waiting-room.js';
import { userExportRoutes } from './user-export.js';
import { seed } from './seed.js';

const svc = createService({
  name: 'ticketing',
  schema: 'ticketing',
  port: config.ports.ticketing,
  migrationsDir: new URL('../migrations/', import.meta.url),
  routes: async (app, ctx) => {
    await routes(app, ctx);
    userExportRoutes(app, ctx);
    await reportRoutes(app, ctx);
    await feedRoutes(app, ctx);
    await insightRoutes(app, ctx);
  },
  consumers,
  jobs: [expireJob, completeEventsJob, refundCancelledJob, admitJob, purgeJob],
  stats: async ({ db }) => (await db.one(
    `SELECT (SELECT count(*) FROM tickets WHERE status <> 'REFUNDED')::int AS tickets_sold,
              (SELECT coalesce(sum(total), 0) FROM orders WHERE status = 'PAID')::bigint AS ticket_gmv,
              (SELECT count(*) FROM events WHERE status = 'PUBLISHED')::int AS events_published`,
  )) ?? {},
  seed,
});

await svc.start();
