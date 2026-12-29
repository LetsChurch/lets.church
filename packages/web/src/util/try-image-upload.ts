import { showFailure } from '@/components/ui/notifications';

/**
 * Upload a form's image, and say why if that fails (the upload limit, a lost
 * connection), so the caller can go on to save the form's other fields. Returns
 * whether it worked: after a failure, leave the image selected to try again.
 */
export async function tryImageUpload(
  name: string,
  upload: () => Promise<void>,
): Promise<boolean> {
  try {
    await upload();
    return true;
  } catch (error) {
    showFailure({
      title: `The ${name} wasn't uploaded`,
      message:
        error instanceof Error && error.message
          ? error.message
          : 'Please try again.',
    });
    return false;
  }
}
