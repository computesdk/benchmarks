import '../src/env.js';
import { ConflictError, Template } from '@superserve/sdk';

// cpu-burst runs Superserve on the standard 1 vCPU / 2 GiB profile with live
// CPU resizing: sandboxes start at `vcpu` and grow to `vcpuMax` under load.
// https://docs.superserve.ai/sandbox/live-cpu-resizing
const NAME = 'csdk-node22-1cpu-2gb-burst4';

const SPEC = {
  name: NAME,
  from: 'node:22',
  vcpu: 1,
  vcpuMax: 4,
  memoryMib: 2048,
} as const;

async function main() {
  const apiKey = process.env.SUPERSERVE_API_KEY;
  if (!apiKey) {
    throw new Error('SUPERSERVE_API_KEY environment variable is not set');
  }

  try {
    const template = await Template.create({ apiKey, ...SPEC });
    await template.waitUntilReady();
    console.log(`Superserve template ${NAME} built successfully`);
    return;
  } catch (error) {
    if (!(error instanceof ConflictError) && !isDuplicateName(error)) {
      throw error;
    }
  }

  // Name is taken: make sure the existing template is usable — a failed
  // build still holds the name.
  const infos = await Template.list({ apiKey, namePrefix: NAME });
  const match = infos.find((t) => t.name === NAME);
  if (!match) {
    throw new Error(`POST /templates returned 409 but no template named ${NAME} exists`);
  }
  const existing = await Template.connect(match.id, { apiKey });
  const info = await existing.getInfo();
  // TemplateInfo doesn't report vcpuMax, so only the floor and memory are checked.
  if (info.vcpu !== SPEC.vcpu || info.memoryMib !== SPEC.memoryMib) {
    throw new Error(
      `Superserve template ${NAME} has vcpu=${info.vcpu} memoryMib=${info.memoryMib}; expected ${SPEC.vcpu}/${SPEC.memoryMib}`,
    );
  }
  if (info.status === 'ready') {
    console.log(`Superserve template ${NAME} already exists and is ready`);
    return;
  }
  if (info.status === 'failed') {
    console.log(
      `Superserve template ${NAME} is failed (${info.errorMessage ?? 'no error'}), rebuilding`,
    );
    await existing.rebuild();
  }
  await existing.waitUntilReady();
  console.log(`Superserve template ${NAME} is ready`);
}

function isDuplicateName(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.toLowerCase().includes('already exists') ||
    message.toLowerCase().includes('already taken') ||
    message.toLowerCase().includes('duplicate') ||
    message.includes('409')
  );
}

main().catch((error) => {
  console.error('Failed to build Superserve template:', error);
  process.exit(1);
});
