import '../src/env.js';
import { Template } from '@superserve/sdk';

// cpu-burst runs Superserve on the standard 1 vCPU / 2 GiB profile with live
// CPU resizing: sandboxes start at `vcpu` and grow to `vcpuMax` under load.
// https://docs.superserve.ai/sandbox/live-cpu-resizing
const NAME = 'csdk-node22-1cpu-2gb-burst4';

async function main() {
  const apiKey = process.env.SUPERSERVE_API_KEY;
  if (!apiKey) {
    throw new Error('SUPERSERVE_API_KEY environment variable is not set');
  }

  try {
    const template = await Template.create({
      apiKey,
      name: NAME,
      from: 'node:22',
      vcpu: 1,
      vcpuMax: 4,
      memoryMib: 2048,
    });
    await template.waitUntilReady();
    console.log(`Superserve template ${NAME} built successfully`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.toLowerCase().includes('already exists') ||
      message.toLowerCase().includes('already taken') ||
      message.toLowerCase().includes('duplicate') ||
      message.includes('409')
    ) {
      console.log('Template already exists, skipping');
      return;
    }
    throw error;
  }
}

main().catch((error) => {
  console.error('Failed to build Superserve template:', error);
  process.exit(1);
});
