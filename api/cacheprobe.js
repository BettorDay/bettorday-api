import { pulled } from './odds/_shared.js';
export default async function handler(req, res) {
  const h = await pulled('probe', 1800, async () => [{ n: Math.random() }]);
  res.setHeader('Cache-Control', 'no-store');
  res.status(200).json({ ...h, sha: (process.env.VERCEL_GIT_COMMIT_SHA || "").slice(0, 7) });
}
