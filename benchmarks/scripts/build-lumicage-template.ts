import 'dotenv/config';
import { lumicage } from '@computesdk/lumicage';

const NAME = 'base-8cpu-16gb';

async function main() {
  const apiKey = process.env.LUMICAGE_API_KEY;
  if (!apiKey) {
    throw new Error('LUMICAGE_API_KEY environment variable is not set');
  }

  const compute = lumicage({ apiKey });
  const existing = await compute.template!.list();
  if (existing.some((t: any) => Array.isArray(t.names) && t.names.includes(NAME))) {
    console.log(`Template ${NAME} already exists, skipping`);
    return;
  }

  try {
    await compute.template!.create({
      name: NAME,
      build: {
        cpuCount: 8,
        memoryMB: 16384,
      },
    } as any);
    console.log(`LumiCage template ${NAME} built successfully`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.toLowerCase().includes('already exists') ||
      message.toLowerCase().includes('already taken') ||
      message.toLowerCase().includes('duplicate')
    ) {
      console.log('Template already exists, skipping');
      return;
    }
    throw error;
  }
}

main().catch((error) => {
  console.error('Failed to build LumiCage template:', error);
  process.exit(1);
});
