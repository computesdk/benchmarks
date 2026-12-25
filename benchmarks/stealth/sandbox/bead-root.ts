import { bead } from '@computesdk/bead';

export const beadRootCompute = () =>
  bead({ apiKey: process.env.BEAD_API_KEY!, domain: process.env.BEAD_DOMAIN, user: 'root' });
