import { accountProcedures } from './procedures/account';
import { apiKeyProcedures } from './procedures/api-keys';
import { authProcedures } from './procedures/auth';
import { channelProcedures } from './procedures/channel';
import { churchProcedures } from './procedures/church';
import { commonProcedures } from './procedures/common';
import { dashboardRouter } from './procedures/dashboard';
import { donationProcedures } from './procedures/donations';
import { homeProcedures } from './procedures/home';
import { libraryProcedures } from './procedures/library';
import { listProcedures } from './procedures/list';
import { mediaProcedures } from './procedures/media';
import { newsletterProcedures } from './procedures/newsletter';
import { notificationProcedures } from './procedures/notifications';
import { playlistProcedures } from './procedures/playlist';
import { searchProcedures } from './procedures/search';
import { seriesProcedures } from './procedures/series';
import { studyGuideProcedures } from './procedures/study-guide';
import {
  twoFactorProcedures,
  twoFactorSignInProcedures,
} from './procedures/two-factor';
import { router } from './trpc';

export const appRouter = router({
  dashboard: dashboardRouter,
  auth: { ...authProcedures, ...twoFactorSignInProcedures },
  account: accountProcedures,
  apiKeys: apiKeyProcedures,
  channel: channelProcedures,
  church: churchProcedures,
  common: commonProcedures,
  donations: donationProcedures,
  home: homeProcedures,
  library: libraryProcedures,
  list: listProcedures,
  media: mediaProcedures,
  newsletter: newsletterProcedures,
  notifications: notificationProcedures,
  playlist: playlistProcedures,
  search: searchProcedures,
  series: seriesProcedures,
  studyGuide: studyGuideProcedures,
  twoFactor: twoFactorProcedures,
});

// AppRouter type lives in ./types (re-exported from ./index); see trpc/types.ts.
