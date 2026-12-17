import type { inferRouterOutputs } from '@trpc/server';

import type { appRouter } from './router';

export type AppRouter = typeof appRouter;
export type RouterOutputs = inferRouterOutputs<AppRouter>;
