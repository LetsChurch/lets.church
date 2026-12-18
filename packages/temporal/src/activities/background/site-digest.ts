import {
  getGrowth,
  getPipelineHealth,
  getViews,
} from '@letschurch/db/site-stats';
import { z } from 'zod';

import logger from '../../util/logger';
import { buildSiteDigestEmail, easternDayStart } from '../../util/site-digest';
import sendEmail from './send-email';

const moduleLogger = logger.child({ module: 'site-digest' });

/** Email ADMIN_EMAIL how yesterday went and what processing still owes. */
export async function sendSiteDigest() {
  const { ADMIN_EMAIL, WEB_URL } = z
    .object({ ADMIN_EMAIL: z.email().optional(), WEB_URL: z.url() })
    .parse(process.env);
  if (!ADMIN_EMAIL) {
    moduleLogger.warn('ADMIN_EMAIL is not set, skipping site digest');
    return;
  }

  const now = new Date();
  const today = easternDayStart(now);
  const yesterday = easternDayStart(now, -1);
  const weekAgo = easternDayStart(now, -7);
  const [dayGrowth, dayViews, weekGrowth, weekViews, health] =
    await Promise.all([
      getGrowth(yesterday, today),
      getViews(yesterday, today),
      getGrowth(weekAgo, today),
      getViews(weekAgo, today),
      getPipelineHealth(),
    ]);

  const email = buildSiteDigestEmail(
    {
      day: yesterday,
      yesterday: { ...dayGrowth, ...dayViews },
      week: { ...weekGrowth, ...weekViews },
      health,
    },
    WEB_URL,
  );
  await sendEmail({ from: 'hello@lets.church', to: [ADMIN_EMAIL], ...email });
  moduleLogger.info('Sent site digest');
}
