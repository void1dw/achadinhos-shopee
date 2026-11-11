import { toProduct, type ProductRow } from '../product-store';
import { createD1CallControl } from './call-control';
import { getProductOffers, ShopeeApiError } from './client';
import { classifyIdentifiedProduct, extractShopeeIdsFromUrl } from './product-match';
import { resolveShortLink } from './short-link-resolver';

type Credentials = Pick<Cloudflare.Env, 'SHOPEE_APP_ID' | 'SHOPEE_APP_SECRET'>;
export type Dependencies = { now?: () => Date; fetcher?: typeof fetch; resolveFetcher?: typeof fetch };
type Job = { id: number; status: 'running' | 'paused' | 'completed'; cancelled_at: string | null; requested: number;
	interval_minutes: number; interval_seconds: number; next_run_at: string; selected: number; completed: number; failed: number;
	valid: number; corrected: number; pending: number };
export type PriceResult = {
	product_id: string; name: string; image: string | null; result: 'valid' | 'corrected' | 'error';
	catalog_price: number | null; catalog_price_max: number | null; api_price: number | null;
	api_price_max: number | null; price_applied: number | null; last_error: string | null;
	status: 'pending' | 'processing' | 'done'; next_attempt_at: string;
};
const LEASE_MS = 3 * 60_000;
class PriceUpdateError extends Error {}

export async function getPriceJob(db: D1Database): Promise<Job | null> {
	return db.prepare(`SELECT j.*, COUNT(i.product_id) AS selected,
		COALESCE(SUM(i.status = 'done'), 0) AS completed,
		COALESCE(SUM(i.result = 'error'), 0) AS failed,
		COALESCE(SUM(i.result = 'valid'), 0) AS valid,
		COALESCE(SUM(i.result = 'corrected'), 0) AS corrected,
		COALESCE(SUM(i.status != 'done' AND i.product_id IS NOT NULL), 0) AS pending
		FROM price_update_jobs j LEFT JOIN price_update_items i ON i.job_id = j.id
		GROUP BY j.id ORDER BY j.id DESC LIMIT 1`).first<Job>();
}

export async function getPriceResults(db: D1Database, jobId: number, page = 1): Promise<PriceResult[]> {
	const offset = (Math.max(1, Math.floor(page)) - 1) * 50;
	const rows = await db.prepare(`SELECT i.product_id, p.name, p.image, i.result, i.catalog_price,
		i.catalog_price_max, i.api_price, i.api_price_max, i.price_applied, i.last_error,
		i.status, i.next_attempt_at FROM price_update_items i JOIN products p ON p.id = i.product_id
		WHERE i.job_id = ? AND i.result IS NOT NULL
		ORDER BY i.checked_at DESC, i.product_id LIMIT 50 OFFSET ?`).bind(jobId, offset).all<PriceResult>();
	return rows.results;
}

export type IntervalUnit = 'seconds' | 'minutes';

export async function startPriceJob(
        db: D1Database, quantity: number, interval: number, now = new Date(), unit: IntervalUnit = 'minutes'
): Promise<void> {
        const intervalSeconds = unit === 'seconds' ? interval : interval * 60;
        if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 100000 ||
                !Number.isSafeInteger(interval) || interval < 1 ||
                (unit === 'seconds' ? interval > 86400 : interval > 1440)) {
                throw new RangeError('Informe uma quantidade válida e um intervalo entre 1 segundo e 24 horas.');
        }
        const key = now.toISOString();
        await db.batch([
                db.prepare(`UPDATE price_update_cursor SET last_product_id = NULL WHERE id = 1
                        AND NOT EXISTS (SELECT 1 FROM products WHERE id > COALESCE(price_update_cursor.last_product_id, ''))
                        AND NOT EXISTS (SELECT 1 FROM price_update_jobs WHERE status IN ('running', 'paused'))`),
                db.prepare(`INSERT INTO price_update_jobs (status, requested, interval_minutes, interval_seconds, created_at, next_run_at)
                        VALUES ('running', ?, ?, ?, ?, ?)`).bind(quantity, Math.ceil(intervalSeconds / 60), intervalSeconds, key, key),
                db.prepare(`INSERT INTO price_update_items (job_id, product_id, status, next_attempt_at)
                        SELECT (SELECT id FROM price_update_jobs WHERE status = 'running'), id, 'pending', ?
                        FROM products WHERE id > COALESCE((SELECT last_product_id FROM price_update_cursor WHERE id = 1), '')
                        ORDER BY id LIMIT ?`).bind(key, quantity),
                db.prepare(`UPDATE price_update_jobs SET status = 'completed'
                        WHERE status = 'running' AND NOT EXISTS
                        (SELECT 1 FROM price_update_items WHERE job_id = price_update_jobs.id)`)
        ]);
}
export async function setPriceJobPaused(db: D1Database, paused: boolean, _now = new Date()): Promise<void> {
	const [result] = await db.batch([
		db.prepare(`UPDATE price_update_jobs SET status = ? WHERE status = ?`)
			.bind(paused ? 'paused' : 'running', paused ? 'running' : 'paused'),
		db.prepare(`UPDATE price_update_items SET status = 'pending', token = NULL
			WHERE status = 'processing' AND job_id IN (SELECT id FROM price_update_jobs WHERE status = 'paused')`)
	]);
	if (result.meta.changes !== 1) throw new Error('Não há execução no estado esperado.');
}

export async function cancelPriceJob(db: D1Database, now = new Date()): Promise<void> {
        const job = await db.prepare(`SELECT id FROM price_update_jobs
                WHERE status IN ('running', 'paused') ORDER BY id DESC LIMIT 1`)
                .first<{ id: number }>();
        if (!job) throw new Error('Não há execução ativa para cancelar.');

        const [cancelled] = await db.batch([
                db.prepare(`UPDATE price_update_jobs SET status = 'completed', cancelled_at = ?
                        WHERE id = ? AND status IN ('running', 'paused')`)
                        .bind(now.toISOString(), job.id),
                db.prepare(`UPDATE price_update_items SET status = 'pending', token = NULL, claimed_at = NULL
                        WHERE job_id = ? AND status = 'processing'`).bind(job.id)
        ]);

        if (cancelled.meta.changes !== 1) {
                throw new Error('A execução mudou de estado antes do cancelamento.');
        }
}

export async function processPriceJob(db: D1Database, credentials: Credentials, deps: Dependencies = {}): Promise<void> {
	const now = deps.now?.() ?? new Date();
	const iso = now.toISOString();
	const token = crypto.randomUUID();
	await db.prepare(`UPDATE price_update_items SET status = 'pending', token = NULL
		WHERE status = 'processing' AND claimed_at < ?`)
		.bind(new Date(now.getTime() - LEASE_MS).toISOString()).run();
	const [claimed] = await db.batch<{ job_id: number; product_id: string }>([db.prepare(`UPDATE price_update_items SET status = 'processing', token = ?, claimed_at = ?
		WHERE (job_id, product_id) = (
			SELECT i.job_id, i.product_id FROM price_update_items i JOIN price_update_jobs j ON j.id = i.job_id
			WHERE j.status = 'running' AND j.next_run_at <= ? AND i.status = 'pending' AND i.next_attempt_at <= ?
			AND NOT EXISTS (SELECT 1 FROM price_update_items active WHERE active.job_id = i.job_id AND active.status = 'processing')
			ORDER BY i.product_id LIMIT 1)
		RETURNING job_id, product_id`).bind(token, iso, iso, iso),
		db.prepare(`UPDATE price_update_jobs SET next_run_at =
			strftime('%Y-%m-%dT%H:%M:%fZ', ?, '+' || interval_seconds || ' seconds')
			WHERE id = (SELECT job_id FROM price_update_items WHERE token = ? AND status = 'processing')`)
			.bind(iso, token)
	]);
	const claim = claimed.results[0];
	if (!claim) return;
	const owned = `EXISTS (SELECT 1 FROM price_update_items i JOIN price_update_jobs j ON j.id = i.job_id
		WHERE i.job_id = ? AND i.product_id = ? AND i.token = ? AND i.status = 'processing' AND j.status = 'running')`;
	const hasClaim = async () => Boolean(await db.prepare(`SELECT 1 AS owned WHERE ${owned}`)
		.bind(claim.job_id, claim.product_id, token).first<{ owned: number }>());
	const guardedFetch = (fetcher: typeof fetch): typeof fetch => async (input, init) => {
		if (!await hasClaim()) throw new PriceUpdateError('Execução pausada ou substituída.');
		return fetcher(input, init);
	};
	let row: ProductRow | null = null;
	let observed: { min: number; max: number | null } | null = null;
	try {
		row = await db.prepare('SELECT * FROM products WHERE id = ?').bind(claim.product_id).first<ProductRow>();
		if (!row) throw new PriceUpdateError('Produto não encontrado no catálogo.');
		const urlIds = extractShopeeIdsFromUrl(row.url);
		let ids = row.item_id && row.shop_id ? { itemId: row.item_id, shopId: row.shop_id } : urlIds;
		if (!ids) {
			const resolved = await resolveShortLink(row.url, { fetcher: guardedFetch(deps.resolveFetcher ?? fetch) });
			if (!resolved.ok) throw new PriceUpdateError(`Não foi possível resolver o link: ${resolved.code}.`);
			ids = resolved.ids;
		}
		if ((row.item_id && row.item_id !== ids.itemId) || (row.shop_id && row.shop_id !== ids.shopId) ||
			(urlIds && (urlIds.itemId !== ids.itemId || urlIds.shopId !== ids.shopId))) {
			throw new PriceUpdateError('Os identificadores do produto e do link não correspondem.');
		}
		if (!await hasClaim()) return;
		const page = await getProductOffers(credentials, { ...ids, page: 1, limit: 1, listType: 0 },
			guardedFetch(deps.fetcher ?? fetch), createD1CallControl(db, 'price-update', { now: deps.now }));
		if (page.pageInfo?.hasNextPage !== false || page.offers.length !== 1 ||
			page.offers[0].product.priceMin == null || page.offers[0].product.priceMax == null) {
			throw new PriceUpdateError('A Shopee retornou uma consulta incompleta ou ambígua.');
		}
		const result = classifyIdentifiedProduct(toProduct(row), ids, row.item_id ? 'linked' : 'url_id',
			page.offers.map((offer) => offer.product));
		if ((result.status !== 'valid' && result.status !== 'price_changed') || result.apiPriceMin === null) {
			throw new PriceUpdateError('A Shopee não confirmou o anúncio e um preço válido.');
		}
		const min = result.apiPriceMin;
		const max = result.apiPriceMax !== null && result.apiPriceMax > min ? result.apiPriceMax : null;
		observed = { min, max };
		const currentMax = row.price_max;
		const guard = [claim.job_id, claim.product_id, token];
		const changed = Math.round(row.price * 100) !== Math.round(min * 100) ||
			Math.round((currentMax ?? row.price) * 100) !== Math.round((max ?? min) * 100);
		const batches = await db.batch([
			db.prepare(`UPDATE products SET
				previous_price = CASE WHEN ? < price THEN price ELSE NULL END,
				previous_price_max = CASE WHEN ? < price THEN price_max ELSE NULL END,
				price = ?, price_max = ?, updated_at = ?
				WHERE id = ? AND url = ? AND item_id IS ? AND shop_id IS ?
				AND ROUND(price * 100) = ROUND(? * 100)
				AND COALESCE(ROUND(price_max * 100), -1) = COALESCE(ROUND(? * 100), -1)
				AND ? = 1 AND (ROUND(price * 100) != ROUND(? * 100) OR
					COALESCE(ROUND(price_max * 100), -1) != COALESCE(ROUND(? * 100), -1))
				AND ${owned}`)
				.bind(min, min, min, max, iso, row.id, row.url, row.item_id, row.shop_id,
					row.price, currentMax, changed ? 1 : 0, min, max, ...guard),
			db.prepare(`UPDATE price_update_items SET status = 'done', token = NULL, last_error = NULL,
				result = ?, catalog_price = ?, catalog_price_max = ?, api_price = ?, api_price_max = ?,
				price_applied = ?, checked_at = ?
				WHERE job_id = ? AND product_id = ? AND token = ? AND status = 'processing'
				AND (? = 0 OR changes() = 1)
				AND EXISTS (SELECT 1 FROM price_update_jobs WHERE id = ? AND status = 'running')
				AND EXISTS (SELECT 1 FROM products WHERE id = ? AND url = ? AND item_id IS ? AND shop_id IS ?
					AND ROUND(price * 100) = ROUND(? * 100)
					AND ROUND(COALESCE(price_max, price) * 100) = ROUND(COALESCE(?, ?) * 100))`)
				.bind(changed ? 'corrected' : 'valid', row.price, currentMax, min, max,
					changed ? 1 : 0, iso, ...guard, changed ? 1 : 0,
					claim.job_id, row.id, row.url, row.item_id, row.shop_id, min, max, min),
			db.prepare(`UPDATE price_update_cursor SET last_product_id = COALESCE((
				SELECT MAX(product_id) FROM price_update_items WHERE job_id = ? AND status = 'done'
				AND product_id < COALESCE((SELECT MIN(product_id) FROM price_update_items
					WHERE job_id = ? AND status != 'done'), char(1114111))), last_product_id)
				WHERE id = 1 AND EXISTS (SELECT 1 FROM price_update_items WHERE job_id = ? AND product_id = ? AND status = 'done')`)
				.bind(claim.job_id, claim.job_id, claim.job_id, row.id),
			db.prepare(`UPDATE price_update_jobs SET
				status = CASE WHEN NOT EXISTS (SELECT 1 FROM price_update_items WHERE job_id = ? AND status != 'done')
					THEN 'completed' ELSE status END
				WHERE id = ? AND status = 'running' AND EXISTS
					(SELECT 1 FROM price_update_items WHERE job_id = ? AND product_id = ? AND status = 'done')`)
				.bind(claim.job_id, claim.job_id, claim.job_id, row.id)
		]);
		if (batches[1]?.meta.changes !== 1) throw new PriceUpdateError('O produto ou a execução mudou durante a consulta.');
	} catch (error) {
		const message = error instanceof ShopeeApiError || error instanceof PriceUpdateError
			? error.message : 'Falha ao consultar ou gravar o resultado. Nova tentativa pendente.';
		console.error('Price update failed:', error);
		await db.prepare(`UPDATE price_update_items SET status = 'pending', token = NULL, attempts = attempts + 1,
			result = 'error', catalog_price = ?, catalog_price_max = ?, api_price = ?, api_price_max = ?,
			price_applied = 0, checked_at = ?, last_error = ?, next_attempt_at = ?
			WHERE job_id = ? AND product_id = ? AND token = ? AND status = 'processing'`)
			.bind(row?.price ?? null, row?.price_max ?? null, observed?.min ?? null, observed?.max ?? null,
				iso, message.slice(0, 250), new Date(now.getTime() + 5 * 60_000).toISOString(),
				claim.job_id, claim.product_id, token).run();
	}
}

export async function startAndProcessPriceJob(
        db: D1Database, credentials: Credentials, quantity: number, interval: number,
        deps: Dependencies = {}, unit: IntervalUnit = 'minutes'
): Promise<void> {
        await startPriceJob(db, quantity, interval, deps.now?.() ?? new Date(), unit);
        await processPriceJob(db, credentials, deps);
}
export async function resumeAndProcessPriceJob(
	db: D1Database, credentials: Credentials, deps: Dependencies = {}
): Promise<void> {
	await setPriceJobPaused(db, false);
	await processPriceJob(db, credentials, deps);
}
