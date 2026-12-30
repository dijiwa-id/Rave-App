import { createService, config, type ServiceContext } from '@rave/service-kit';
import type { FastifyInstance } from 'fastify';
import { adminRoutes, scheduledReleaseJob } from './admin.js';
import { insightRoutes } from './insights.js';
import { consumers, listenersDecayJob } from './consumers.js';
import { publicRoutes } from './routes.js';
import { reportRoutes } from './reports.js';
import { shareRoutes } from './share.js';
import { seed } from './seed.js';
import { syncGenres } from './genres-sync.js';
import { studioRoutes } from './studio.js';
import { podcastRoutes } from './podcasts.js';
import { feedRoutes } from './feed.js';
import { partCleanupJob, qcBackfillJob, renditionPeakBackfillJob, transcodeJob } from './audio.js';
import { spectrumJob, spectrumRoutes } from './spectrum.js';
import { cacheEvictionJob, storageStatusRoutes } from './storage.js';
import { offlineArtifactJob, offlineRoutes } from './offline.js';

async function routes(app: FastifyInstance, ctx: ServiceContext) {
  storageStatusRoutes(app);
  await syncGenres(ctx);
  await publicRoutes(app, ctx);
  await spectrumRoutes(app, ctx);
  await studioRoutes(app, ctx);
  await adminRoutes(app, ctx);
  await podcastRoutes(app, ctx);
  await feedRoutes(app, ctx);
  await reportRoutes(app, ctx);
  await insightRoutes(app, ctx);
  await shareRoutes(app, ctx);
  await offlineRoutes(app, ctx);
}

const svc = createService({
  name: 'catalog',
  schema: 'catalog',
  port: config.ports.catalog,
  migrationsDir: new URL('../migrations/', import.meta.url),
  routes,
  consumers,
  jobs: [scheduledReleaseJob, listenersDecayJob, transcodeJob, qcBackfillJob, renditionPeakBackfillJob, partCleanupJob, spectrumJob, offlineArtifactJob, cacheEvictionJob],
  stats: async ({ db }) =>
    (await db.one(
      `SELECT (SELECT count(*) FROM artists)::int AS artists,
              (SELECT count(*) FROM tracks t JOIN releases r ON r.id = t.release_id WHERE r.status = 'LIVE')::int AS tracks_live,
              (SELECT count(*) FROM releases WHERE status = 'IN_REVIEW')::int AS releases_in_review,
              (SELECT count(*) FROM releases)::int AS releases,
              (SELECT count(*) FROM shows)::int AS shows,
              (SELECT count(*) FROM uploads WHERE completed_at IS NOT NULL)::int AS uploads`,
    )) ?? {},
  seed,
});

await svc.start();
