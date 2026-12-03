import { ImageNameTakenError, NotFoundError } from '@daytona/sdk/v2';
import type { Image, ImagesService } from '@daytona/sdk/v2';
import { DAYTONA_IMAGE_NAME } from './daytona-options.js';

type PreparedImage = Pick<Image, 'id' | 'status'>;
type ImageRegistry = {
  [K in 'get' | 'pull']: (...args: Parameters<ImagesService[K]>) => Promise<PreparedImage>;
};

/** Reuse a ready named image; import a missing image or retry a failed import. */
export async function prepareDaytonaImage(images: ImageRegistry): Promise<PreparedImage> {
  const wait = { wait: 'ready', timeoutSeconds: 600 } as const;
  let image: PreparedImage | undefined;
  try {
    image = await images.get(DAYTONA_IMAGE_NAME, wait);
  } catch (error) {
    // Authentication, capacity and readiness errors must fail setup.
    if (!(error instanceof NotFoundError)) throw error;
  }
  // Identical named imports reuse the image, or re-import it after a failure.
  if (image?.status !== 'ready') {
    try {
      image = await images.pull('node:22', { name: DAYTONA_IMAGE_NAME, wait: true, timeoutSeconds: 600 });
    } catch (error) {
      // Concurrent matrix jobs can register the same name. Wait for the winner.
      if (!(error instanceof ImageNameTakenError)) throw error;
      image = await images.get(DAYTONA_IMAGE_NAME, wait);
    }
  }
  // get(wait: 'ready') can return a terminal failed image rather than throw.
  if (image.status !== 'ready') {
    throw new Error(`Daytona image ${DAYTONA_IMAGE_NAME} (${image.id}) is ${image.status}; expected ready`);
  }
  return image;
}
