import { router } from '../../trpc';
import { adminRouter } from './admin';
import { analyticsRouter } from './analytics';
import { channelRouter } from './channels';
import { churchRouter } from './churches';
import { importSourcesRouter } from './import-sources';
import { liveStreamingRouter } from './live-streaming';
import { mirrorRouter } from './mirror';
import { organizationRouter } from './organizations';

export const dashboardRouter = router({
  admin: adminRouter,
  analytics: analyticsRouter,
  channels: channelRouter,
  churches: churchRouter,
  importSources: importSourcesRouter,
  liveStreaming: liveStreamingRouter,
  mirror: mirrorRouter,
  organizations: organizationRouter,
});
