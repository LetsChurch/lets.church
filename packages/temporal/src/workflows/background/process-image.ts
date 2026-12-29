import {
  ParentClosePolicy,
  patched,
  proxyActivities,
  startChild,
} from '@temporalio/workflow';

import type * as processUploadActivities from '../../activities/background';
import { BACKGROUND_QUEUE, PRIORITY_SYSTEM } from '../../queues';
import type { UploadPostProcessValue } from '../../util/types';
import { moderateImageWorkflow } from './moderate-image';

const {
  setUploadThumbnail,
  setChannelAvatar,
  setChannelDefaultThumbnail,
  setChannelCover,
  setOrganizationAvatar,
  setOrganizationCover,
  setProfileAvatar,
  processImage,
} = proxyActivities<typeof processUploadActivities>({
  startToCloseTimeout: '60 minutes',
  heartbeatTimeout: '1 minute',
  taskQueue: BACKGROUND_QUEUE,
  retry: { maximumAttempts: 5 },
});

export async function processImageWorkflow(
  targetId: string,
  s3UploadKey: string,
  postProcess: UploadPostProcessValue,
  // When the uploader finished (web server clock); see uploadDoneSignal.
  requestedAt?: string,
) {
  const { path, blurhash, storageLocation } = await processImage(
    postProcess,
    targetId,
    s3UploadKey,
  );

  if (postProcess === 'thumbnail') {
    // A thumbnail choice the editor made after asking for this image
    // supersedes it. `requestedAt` is absent mid-deploy (a web pod or parent
    // workflow from before it existed); the image is then applied unguarded
    // and unstamped, which the upload page's poll recognizes as success. Don't
    // substitute another time: the page only knows the one it was given.
    await setUploadThumbnail(targetId, path, blurhash, requestedAt);
  } else if (postProcess === 'profileAvatar') {
    await setProfileAvatar(targetId, path, blurhash, storageLocation);
  } else if (postProcess === 'channelAvatar') {
    await setChannelAvatar(targetId, path, blurhash, storageLocation);
  } else if (postProcess === 'channelDefaultThumbnail') {
    await setChannelDefaultThumbnail(targetId, path, blurhash, storageLocation);
  } else if (postProcess === 'channelCover') {
    await setChannelCover(targetId, path, blurhash, storageLocation);
  } else if (postProcess === 'organizationAvatar') {
    await setOrganizationAvatar(targetId, path, blurhash, storageLocation);
  } else if (postProcess === 'organizationCover') {
    await setOrganizationCover(targetId, path, blurhash, storageLocation);
  }

  // The image is live; screen it on its own time, so a Jev outage never holds
  // up or fails an upload. A superseded thumbnail goes too: its file is public
  // all the same.
  if (postProcess !== 'media' && patched('moderate-image-v1')) {
    await startChild(moderateImageWorkflow, {
      args: [{ path, imageType: postProcess, targetId }],
      workflowId: `moderateImage:${path}`,
      taskQueue: BACKGROUND_QUEUE,
      priority: { priorityKey: PRIORITY_SYSTEM },
      parentClosePolicy: ParentClosePolicy.ABANDON,
      staticSummary: `Moderate image (${postProcess})`,
    });
  }
}
