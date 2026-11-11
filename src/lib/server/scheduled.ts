import { processPriceJob } from './shopee/price-update';

export async function handleScheduled(
	env: Pick<Cloudflare.Env, 'CANDIDATES_DB' | 'SHOPEE_APP_ID' | 'SHOPEE_APP_SECRET'>,
	ctx: { waitUntil(promise: Promise<unknown>): void },
	deps?: Parameters<typeof processPriceJob>[2]
): Promise<void> {
	if (!env.CANDIDATES_DB) {
		console.error('Price update: D1 unavailable.');
		return;
	}
	const work = processPriceJob(env.CANDIDATES_DB, env, deps);
	ctx.waitUntil(work);
	await work;
}
