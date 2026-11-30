import 'dotenv/config';
import { Daytona } from '@daytona/sdk';
import { prepareDaytonaImage } from '../sandbox/daytona-image.js';
import { DAYTONA_IMAGE_NAME } from '../sandbox/daytona-options.js';

async function main() {
  const apiKey = process.env.DAYTONA_API_KEY;
  if (!apiKey) throw new Error('DAYTONA_API_KEY environment variable is not set');

  const daytona = new Daytona({ apiKey }).v2;
  try {
    const image = await prepareDaytonaImage(daytona.images);
    console.log(`Daytona image ${DAYTONA_IMAGE_NAME} is ready (${image.id})`);
  } finally {
    await daytona.close();
  }
}

main().catch((error) => {
  console.error('Failed to prepare Daytona image:', error);
  process.exit(1);
});
