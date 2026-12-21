import { defineBenchmarkConfig, defineTask } from '../../bench-config.js';
export const config = defineBenchmarkConfig({
  benchmarkSlug: 'cancellation-fixture', benchmarkName: 'Cancellation fixture',
  iterations: 100, concurrency: 1, participants: [{ name: 'local', requiredEnvVars: [] }],
});
export const task = defineTask(async () => {
  console.log('RESOURCE_CREATED');
  try { await new Promise(resolve => setTimeout(resolve, 200)); }
  finally { console.log('RESOURCE_DESTROYED'); }
});
export const beforeExit = async () => {
  await new Promise(resolve => setTimeout(resolve, 20));
  console.log('LATE_CLEANUPS_DRAINED');
};
