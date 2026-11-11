import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestPlatformProxy } from './helpers/d1.ts';
import {
	cleanupCallControl,
	createD1CallControl,
	createMemoryCallControl,
	type ShopeeCallControl
} from '../src/lib/server/shopee/call-control.ts';
import {
	getProductOffers,
	getProductOffersBatch,
	probeCommissionFieldsBatch,
	runShopeeDiagnostic,
	ShopeeApiError,
	shopeeErrorHttpStatus
} from '../src/lib/server/shopee/client.ts';
import { handleShopeeCommissionProbe } from '../src/lib/server/shopee/commission-probe.ts';
import { handleShopeeItemLookup } from '../src/lib/server/shopee/item-lookup.ts';
import { shopeeRevalidator } from '../src/lib/server/shopee/catalog-add.ts';
import { createAdminSession } from '../src/lib/server/admin-auth.ts';

async function getApiUsage(db: D1Database, now: Date) {
	const hour = new Date(now.getTime() - 3_600_000).toISOString();
	const day = new Date(now.getTime() - 86_400_000).toISOString();
	const row = await db.prepare(`SELECT
		(SELECT COUNT(*) FROM shopee_api_calls WHERE reserved_at > ?) +
		(SELECT COALESCE(SUM(calls), 0) FROM shopee_api_usage WHERE occurred_at > ?) AS callsLastHour,
		(SELECT COUNT(*) FROM shopee_api_calls WHERE outcome = 'rate_limited' AND reserved_at >= ?) +
		(SELECT COUNT(*) FROM shopee_api_usage WHERE rate_limited = 1 AND occurred_at >= ?) AS rateLimitedLast24h`)
		.bind(hour, hour, day, day).first<{ callsLastHour: number; rateLimitedLast24h: number }>();
	assert.ok(row);
	return row;
}

const credentials = { SHOPEE_APP_ID: '12345', SHOPEE_APP_SECRET: 'test-secret' };
const query = { page: 1, limit: 1, listType: 0 };

function okFetcher(): { fetcher: typeof fetch; calls: () => number } {
	let calls = 0;
	const fetcher = (async (_url: unknown, init?: RequestInit) => {
		calls += 1;
		const body = JSON.parse(String(init?.body)) as { query: string };
		const aliases = [...body.query.matchAll(/(\w+): productOfferV2/g)].map((match) => match[1]!);
		return Response.json({
			data: Object.fromEntries(aliases.map((alias) => [alias, { nodes: [], pageInfo: {} }]))
		});
	}) as typeof fetch;
	return { fetcher, calls: () => calls };
}

test('uma chamada individual reserva e contabiliza uma chamada', async () => {
	const control = createMemoryCallControl({ budget: 5 });
	const { fetcher, calls } = okFetcher();
	await getProductOffers(credentials, query, fetcher, control);
	assert.equal(calls(), 1);
	assert.equal(control.counters.reserved, 1);
	assert.deepEqual(control.settlements, [{ outcome: 'success' }]);
});

test('um lote com 10 aliases conta como uma única chamada', async () => {
	const control = createMemoryCallControl({ budget: 5 });
	const { fetcher, calls } = okFetcher();
	const pages = await getProductOffersBatch(
		credentials,
		Array.from({ length: 10 }, (_, index) => ({
			...query,
			itemId: String(index + 1),
			shopId: '9'
		})),
		fetcher,
		control
	);
	assert.equal(pages.length, 10);
	assert.equal(calls(), 1);
	assert.equal(control.counters.reserved, 1);
});

test('um lote de 10 consultas só com itemId não envia shopId e não mistura resultados', async () => {
	const control = createMemoryCallControl({ budget: 5 });
	let calls = 0;
	let sentQuery = '';
	const fetcher = (async (_url: unknown, init?: RequestInit) => {
		calls += 1;
		sentQuery = (JSON.parse(String(init?.body)) as { query: string }).query;
		const aliases = [...sentQuery.matchAll(/(p\d+): productOfferV2/g)].map((match) => match[1]!);
		return Response.json({
			data: Object.fromEntries(
				aliases.map((alias) => {
					const index = Number(alias.slice(1));
					return [
						alias,
						{
							nodes: [
								{
									itemId: String(index + 1),
									shopId: String(index + 101),
									productName: `Produto ${index + 1}`
								}
							],
							pageInfo: { page: 1, limit: 1, hasNextPage: false }
						}
					];
				})
			)
		});
	}) as typeof fetch;
	const pages = await getProductOffersBatch(
		credentials,
		Array.from({ length: 10 }, (_, index) => ({ ...query, itemId: String(index + 1) })),
		fetcher,
		control
	);
	assert.equal(pages.length, 10);
	assert.equal(calls, 1);
	assert.equal(control.counters.reserved, 1);
	assert.doesNotMatch(sentQuery, /shopId:/);
	pages.forEach((page, index) => {
		assert.equal(page.offers.length, 1);
		assert.equal(page.offers[0]?.product.itemId, String(index + 1));
		assert.equal(page.offers[0]?.product.shopId, String(index + 101));
	});
});
test('retentativa usa forRetry e conta como nova chamada', async () => {
	const control = createMemoryCallControl({ budget: 5 });
	const { fetcher } = okFetcher();
	await getProductOffers(credentials, query, fetcher, control);
	await getProductOffers(credentials, query, fetcher, control.forRetry());
	assert.equal(control.counters.reserved, 2);
	assert.equal(control.counters.retries, 1);
	assert.deepEqual(control.retryFlags, [false, true]);
});

test('timeout e falha de transporte são contabilizados', async () => {
	const control = createMemoryCallControl({ budget: 5 });
	const aborting = ((_url: unknown, init?: RequestInit) =>
		new Promise((_resolve, reject) => {
			init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
		})) as typeof fetch;
	const originalSetTimeout = globalThis.setTimeout;
	globalThis.setTimeout = ((handler: () => void) => originalSetTimeout(handler, 1)) as never;
	try {
		await assert.rejects(
			getProductOffers(credentials, query, aborting, control),
			(error) => error instanceof ShopeeApiError && error.code === 'SHOPEE_TIMEOUT'
		);
	} finally {
		globalThis.setTimeout = originalSetTimeout;
	}
	await assert.rejects(
		getProductOffers(
			credentials,
			query,
			(async () => {
				throw new Error('network');
			}) as typeof fetch,
			control
		)
	);
	assert.equal(control.counters.reserved, 2);
	assert.deepEqual(
		control.settlements.map((item) => item.outcome),
		['timeout', 'transport_error']
	);
});

test('HTTP 429, HTTP 5xx e erro GraphQL de rate limit são registrados', async () => {
	const control = createMemoryCallControl({ budget: 10 });
	await assert.rejects(
		getProductOffers(
			credentials,
			query,
			(async () => new Response('x', { status: 429 })) as typeof fetch,
			control
		),
		(error) => error instanceof ShopeeApiError && error.kind === 'rate_limit'
	);
	await assert.rejects(
		getProductOffers(
			credentials,
			query,
			(async () => new Response('x', { status: 503 })) as typeof fetch,
			control
		)
	);
	await assert.rejects(
		getProductOffers(
			credentials,
			query,
			(async () =>
				Response.json({ errors: [{ message: 'r', extensions: { code: 10030 } }] })) as typeof fetch,
			control
		),
		(error) => error instanceof ShopeeApiError && error.kind === 'rate_limit'
	);
	assert.deepEqual(control.settlements, [
		{ outcome: 'rate_limited', errorCode: 'SHOPEE_RATE_LIMIT', httpStatus: 429 },
		{ outcome: 'http_error', errorCode: 'SHOPEE_HTTP_503', httpStatus: 503 },
		{ outcome: 'rate_limited', errorCode: 'SHOPEE_RATE_LIMIT' }
	]);
});

test('orçamento esgotado impede a chamada HTTP', async () => {
	const control = createMemoryCallControl({ budget: 0 });
	const { fetcher, calls } = okFetcher();
	await assert.rejects(getProductOffers(credentials, query, fetcher, control), (error) => {
		assert.ok(error instanceof ShopeeApiError);
		assert.equal(error.kind, 'budget');
		assert.equal(error.code, 'SHOPEE_BUDGET_EXHAUSTED');
		assert.equal(shopeeErrorHttpStatus(error), 429);
		return true;
	});
	assert.equal(calls(), 0);
});

test('falha no controle bloqueia a chamada sem autorização', async () => {
	const failing: ShopeeCallControl = {
		counters: { reserved: 0, retries: 0 },
		forRetry: () => failing,
		reserve: async () => ({ ok: false, reason: 'control_unavailable' }),
		begin: async () => false,
		settle: async () => {}
	};
	const { fetcher, calls } = okFetcher();
	await assert.rejects(getProductOffers(credentials, query, fetcher, failing), (error) => {
		assert.ok(error instanceof ShopeeApiError);
		assert.equal(error.code, 'SHOPEE_CALL_CONTROL_UNAVAILABLE');
		assert.equal(shopeeErrorHttpStatus(error), 503);
		return true;
	});
	assert.equal(calls(), 0);
});

test('fetch real sem controle é recusado; fetcher injetado sem controle segue funcionando', async () => {
	const originalFetch = globalThis.fetch;
	let realCalls = 0;
	globalThis.fetch = (async () => {
		realCalls += 1;
		return Response.json({});
	}) as typeof fetch;
	try {
		await assert.rejects(
			getProductOffers(credentials, query),
			(error) => error instanceof ShopeeApiError && error.code === 'SHOPEE_CALL_CONTROL_REQUIRED'
		);
		assert.equal(realCalls, 0);
	} finally {
		globalThis.fetch = originalFetch;
	}
	const { fetcher, calls } = okFetcher();
	await getProductOffers(credentials, query, fetcher);
	assert.equal(calls(), 1);
});

test('diagnóstico não faz novas chamadas após rate limit', async () => {
	const control = createMemoryCallControl({ budget: 50 });
	let calls = 0;
	const limited = (async () => {
		calls += 1;
		return new Response('x', { status: 429 });
	}) as typeof fetch;
	const result = await runShopeeDiagnostic(credentials, limited, control);
	assert.equal(calls, 1);
	assert.equal(result.httpCalls, 1);
	assert.equal(control.counters.reserved, 1);
});

test('diagnóstico sem orçamento não faz chamadas HTTP', async () => {
	const control = createMemoryCallControl({ budget: 0 });
	const { fetcher, calls } = okFetcher();
	const result = await runShopeeDiagnostic(credentials, fetcher, control);
	assert.equal(calls(), 0);
	assert.equal(result.httpCalls, 0);
});

test('probe de comissão, revalidador e consulta de item passam pelo controle', async () => {
	const control = createMemoryCallControl({ budget: 10 });
	const { fetcher, calls } = okFetcher();
	await probeCommissionFieldsBatch(credentials, [{ itemId: '1', shopId: '2' }], fetcher, control);
	await shopeeRevalidator(credentials, fetcher, control)([{ itemId: '1', shopId: '2' }]);
	assert.equal(calls(), 2);
	assert.equal(control.counters.reserved, 2);

	const secret = 'local-session-secret-with-more-than-thirty-two-characters';
	const env = {
		...credentials,
		ADMIN_USERNAME: 'lia-admin',
		ADMIN_PASSWORD: 'local-password-with-more-than-thirty-two-characters',
		ADMIN_SESSION_SECRET: secret
	};
	const token = await createAdminSession(secret);
	const lookup = await handleShopeeItemLookup(
		new URL('https://x.test/admin/shopee/item-lookup?itemId=1&shopId=2'),
		token,
		env,
		fetcher,
		control
	);
	assert.equal(lookup.status, 200);
	const probe = await handleShopeeCommissionProbe(
		token,
		env,
		fetcher,
		new URL('https://x.test/admin/shopee/commission-probe?items=1:2'),
		control
	);
	assert.equal(probe.status, 200);
	assert.equal(control.counters.reserved, 4);

	const exhausted = createMemoryCallControl({ budget: 0 });
	const blocked = await handleShopeeItemLookup(
		new URL('https://x.test/admin/shopee/item-lookup?itemId=1&shopId=2'),
		token,
		env,
		fetcher,
		exhausted
	);
	assert.equal(blocked.status, 429);
	assert.equal(calls(), 4);
});

test('controle D1: reservas atômicas, concorrência, contabilização e estatísticas', async () => {
	const platform = await createTestPlatformProxy();
	const db = platform.env.CANDIDATES_DB;
	const source = `ctl-test-${crypto.randomUUID()}`;
	const savedBudget = { value: null as number | null };
	try {
		const row = await db
			.prepare('SELECT hourly_call_budget AS b FROM monitor_settings WHERE id = 1')
			.first<{ b: number }>();
		savedBudget.value = row?.b ?? null;

		// Usa um relógio no futuro distante para isolar a janela de outras chamadas reais do teste.
		const base = Date.now() + 10 * 365 * 24 * 3600 * 1000;
		const control = createD1CallControl(db, source, { now: () => new Date(base) });
		const usedNow = async () => (await getApiUsage(db, new Date(base))).callsLastHour;

		const used = await usedNow();
		await db
			.prepare('UPDATE monitor_settings SET hourly_call_budget = 1 WHERE id = 1')
			.run();

		const results = await Promise.all(Array.from({ length: 8 }, () => control.reserve()));
		const granted = results.filter((result) => result.ok);
		assert.equal(granted.length, 1);
		assert.equal(await usedNow(), used + 1);
		assert.equal(control.counters.reserved, 1);

		const first = granted[0];
		assert.ok(first?.ok);
		await control.settle(first.id, { outcome: 'rate_limited', httpStatus: 429 });
		const usage = await getApiUsage(db, new Date(base));
		assert.ok(usage.rateLimitedLast24h >= 1);
		const mine = await db.prepare('SELECT COUNT(*) AS calls FROM shopee_api_calls WHERE source = ?')
			.bind(source).first<{ calls: number }>();
		assert.equal(mine?.calls, 1);

		const retry = control.forRetry();
		await db.prepare('UPDATE monitor_settings SET hourly_call_budget = 2 WHERE id = 1').run();
		assert.equal((await retry.reserve()).ok, true);
		assert.equal(control.counters.retries, 1);
		// Falha do D1 impede a reserva.
		const broken = createD1CallControl(
			{
				prepare: () => {
					throw new Error('d1 down');
				}
			} as unknown as D1Database,
			source
		);
		assert.deepEqual(await broken.reserve(), { ok: false, reason: 'control_unavailable' });
	} finally {
		try {
			await db.prepare('DELETE FROM shopee_api_calls WHERE source = ?').bind(source).run();
			await db.prepare('DELETE FROM shopee_api_control_events WHERE source = ?').bind(source).run();
			if (savedBudget.value !== null) {
				await db
					.prepare('UPDATE monitor_settings SET hourly_call_budget = ? WHERE id = 1')
					.bind(savedBudget.value)
					.run();
			}
		} finally {
			await platform.dispose();
		}
	}
});

test('orçamento D1 é global, móvel e impede liquidação por outro controle', async () => {
	const platform = await createTestPlatformProxy();
	const db = platform.env.CANDIDATES_DB;
	try {
		let now = new Date('2035-01-01T12:00:00.000Z');
		await db.prepare('UPDATE monitor_settings SET hourly_call_budget = 2 WHERE id = 1').run();
		const a = createD1CallControl(db, 'a', { now: () => now });
		const b = createD1CallControl(db, 'b', { now: () => now });
		const attempts = await Promise.all([a.reserve(), b.reserve(), a.reserve(), b.reserve()]);
		const accepted = attempts.filter((result) => result.ok);
		assert.equal(accepted.length, 2);
		assert.equal(attempts.filter((result) => !result.ok && result.reason === 'budget_exhausted').length, 2);
		for (const [index, result] of attempts.entries()) {
			if (result.ok) assert.equal(await (index % 2 === 0 ? a : b).begin(result.id), true);
		}
		const index = attempts.findIndex((result) => result.ok);
		const reservation = attempts[index];
		assert.ok(reservation?.ok);
		const owner = index % 2 === 0 ? a : b;
		const other = index % 2 === 0 ? b : a;
		await other.settle(reservation.id, { outcome: 'success' });
		const before = await db.prepare('SELECT outcome FROM shopee_api_calls WHERE id = ?')
			.bind(reservation.id).first<{ outcome: string }>();
		assert.equal(before?.outcome, 'pending');
		await owner.settle(reservation.id, { outcome: 'success' });
		now = new Date(now.getTime() + 60 * 60 * 1000 - 1);
		assert.deepEqual(await a.reserve(), { ok: false, reason: 'budget_exhausted' });
		now = new Date(now.getTime() + 1);
		assert.equal((await a.forRetry().reserve()).ok, true);
		assert.equal(a.counters.retries, 1);
	} finally {
		await platform.dispose();
	}
});

test('reservas não enviadas expiram sem autorizar envio tardio; envio incerto continua contabilizado', async () => {
	const platform = await createTestPlatformProxy();
	const db = platform.env.CANDIDATES_DB;
	try {
		let now = new Date('2035-01-01T12:00:00.000Z');
		await db.prepare('UPDATE monitor_settings SET hourly_call_budget = 2 WHERE id = 1').run();
		const a = createD1CallControl(db, 'manual', { now: () => now });
		const b = createD1CallControl(db, 'cron', { now: () => now });
		const [unsent, sending] = await Promise.all([a.reserve(), b.reserve()]);
		assert.ok(unsent.ok && sending.ok);
		assert.equal(await a.begin(sending.id), false);
		assert.equal(await b.begin(sending.id), true);
		assert.equal(await b.begin(sending.id), false);
		now = new Date(now.getTime() + 5 * 60 * 1000 + 1);
		await cleanupCallControl(db, now);
		assert.equal(await a.begin(unsent.id), false);
		assert.equal((await getApiUsage(db, now)).callsLastHour, 1);
		const row = await db.prepare('SELECT outcome, dispatch_state FROM shopee_api_calls WHERE id = ?')
			.bind(sending.id).first<{ outcome: string; dispatch_state: string }>();
		assert.deepEqual(row, { outcome: 'abandoned', dispatch_state: 'sending' });
		const attempts = await Promise.all([a.reserve(), b.reserve()]);
		assert.equal(attempts.filter((attempt) => attempt.ok).length, 1);
		now = new Date('2035-01-01T13:00:00.000Z');
		assert.equal((await a.reserve()).ok, true);
	} finally {
		await platform.dispose();
	}
});

test('início de envio e limpeza concorrentes nunca liberam uma reserva autorizada', async () => {
	const platform = await createTestPlatformProxy();
	const db = platform.env.CANDIDATES_DB;
	try {
		let now = new Date('2035-01-01T12:00:00.000Z');
		const control = createD1CallControl(db, 'race', { now: () => now });
		const reservation = await control.reserve();
		assert.ok(reservation.ok);
		now = new Date(now.getTime() + 5 * 60 * 1000 + 1);
		const [authorized] = await Promise.all([control.begin(reservation.id), cleanupCallControl(db, now)]);
		assert.equal(authorized, false);
		assert.equal(await db.prepare('SELECT id FROM shopee_api_calls WHERE id = ?').bind(reservation.id).first(), null);
	} finally {
		await platform.dispose();
	}
});

test('corrida entre início autorizado e limpeza mantém a reserva se houve autorização', async () => {
	const platform = await createTestPlatformProxy();
	const db = platform.env.CANDIDATES_DB;
	try {
		const base = new Date('2035-01-01T12:00:00.000Z');
		let now = base;
		const control = createD1CallControl(db, 'race', { now: () => now });
		const reservation = await control.reserve();
		assert.ok(reservation.ok);
		now = new Date(base.getTime() + 5 * 60 * 1000 - 1);
		const [authorized] = await Promise.all([
			control.begin(reservation.id),
			cleanupCallControl(db, new Date(base.getTime() + 5 * 60 * 1000 + 1))
		]);
		const row = await db.prepare('SELECT dispatch_state FROM shopee_api_calls WHERE id = ?')
			.bind(reservation.id).first<{ dispatch_state: string }>();
		assert.equal(row?.dispatch_state ?? null, authorized ? 'sending' : null);
	} finally {
		await platform.dispose();
	}
});

test('limite efetivo de 100 é compartilhado mesmo com configuração antiga maior', async () => {
	const platform = await createTestPlatformProxy();
	const db = platform.env.CANDIDATES_DB;
	try {
		const now = new Date('2035-01-01T12:00:00.000Z');
		await db.prepare('UPDATE monitor_settings SET hourly_call_budget = 2000 WHERE id = 1').run();
		const insert = db.prepare(`INSERT INTO shopee_api_calls (source, reserved_at, outcome)
			VALUES ('historico', ?, 'success')`);
		await db.batch(Array.from({ length: 98 }, () => insert.bind(now.toISOString())));
		const manual = createD1CallControl(db, 'manual', { now: () => now });
		const scheduled = createD1CallControl(db, 'scheduled', { now: () => now });
		const reservations = await Promise.all([manual.reserve(), scheduled.reserve(), manual.reserve(), scheduled.reserve()]);
		assert.equal(reservations.filter((reservation) => reservation.ok).length, 2);
		assert.equal(reservations.filter((reservation) => !reservation.ok && reservation.reason === 'budget_exhausted').length, 2);
		assert.equal((await getApiUsage(db, now)).callsLastHour, 100);
	} finally {
		await platform.dispose();
	}
});

test('retry D1 consome nova reserva e não envia HTTP após esgotar o orçamento', async () => {
	const platform = await createTestPlatformProxy();
	const db = platform.env.CANDIDATES_DB;
	try {
		await db.prepare('UPDATE monitor_settings SET hourly_call_budget = 1 WHERE id = 1').run();
		const control = createD1CallControl(db, 'retry-test');
		let calls = 0;
		const fetcher = (async () => {
			calls += 1;
			return new Response('unavailable', { status: 503 });
		}) as typeof fetch;
		await assert.rejects(getProductOffers(credentials, query, fetcher, control));
		await assert.rejects(getProductOffers(credentials, query, fetcher, control.forRetry()),
			(error) => error instanceof ShopeeApiError && error.code === 'SHOPEE_BUDGET_EXHAUSTED');
		assert.equal(calls, 1);
		assert.equal(control.counters.reserved, 1);
		assert.equal(control.counters.retries, 0);
		await db.prepare('UPDATE monitor_settings SET hourly_call_budget = 2 WHERE id = 1').run();
		await assert.rejects(getProductOffers(credentials, query, fetcher, control.forRetry()));
		assert.equal(calls, 2);
		assert.equal(control.counters.retries, 1);
		assert.equal((await db.prepare("SELECT COUNT(*) AS n FROM shopee_api_calls WHERE is_retry = 1").first<{ n: number }>())?.n, 1);
		await db.prepare('DELETE FROM monitor_settings WHERE id = 1').run();
		assert.deepEqual(await control.reserve(), { ok: false, reason: 'control_unavailable' });
	} finally {
		await platform.dispose();
	}
});

function fakeResponse(json: () => Promise<unknown>): Response {
	return { ok: true, status: 200, json } as unknown as Response;
}

test('HTTP 200 com JSON inv�lido liquida como invalid_response', async () => {
	const control = createMemoryCallControl({ budget: 5 });
	await assert.rejects(
		getProductOffers(
			credentials,
			query,
			(async () =>
				fakeResponse(async () => {
					throw new SyntaxError('Unexpected token');
				})) as typeof fetch,
			control
		),
		(error) => error instanceof ShopeeApiError && error.code === 'SHOPEE_INVALID_RESPONSE'
	);
	assert.deepEqual(control.settlements, [
		{ outcome: 'invalid_response', errorCode: 'SHOPEE_INVALID_RESPONSE' }
	]);
});

test('resposta inv�lida no processamento GraphQL liquida como invalid_response', async () => {
	const control = createMemoryCallControl({ budget: 5 });
	await assert.rejects(
		getProductOffers(
			credentials,
			query,
			(async () => Response.json({ errors: 'formato inesperado' })) as typeof fetch,
			control
		),
		(error) => error instanceof ShopeeApiError && error.code === 'SHOPEE_INVALID_RESPONSE'
	);
	assert.equal(control.settlements.length, 1);
	assert.equal(control.settlements[0]?.outcome, 'invalid_response');
});

test('exce��o inesperada no parse liquida a reserva sem vazar detalhes', async () => {
	const control = createMemoryCallControl({ budget: 5 });
	const body = {};
	Object.defineProperty(body, 'errors', {
		enumerable: true,
		get() {
			throw new Error('detalhe interno sens�vel');
		}
	});
	await assert.rejects(
		getProductOffers(
			credentials,
			query,
			(async () => fakeResponse(async () => body)) as typeof fetch,
			control
		),
		(error) =>
			error instanceof ShopeeApiError &&
			error.code === 'SHOPEE_INVALID_RESPONSE' &&
			!error.message.includes('sens�vel')
	);
	assert.deepEqual(
		control.settlements.map((item) => item.outcome),
		['invalid_response']
	);
});

function fakeD1(options: { lastRowId: unknown; updateChanges: number }) {
	const events: string[] = [];
	const db = {
		prepare(sql: string) {
			return {
				bind: (...args: unknown[]) => ({
					async run() {
						if (sql.startsWith('INSERT INTO shopee_api_control_events')) {
							events.push(String(args[0]) + ':' + String(args[3]));
							return { meta: { changes: 1 } };
						}
						if (sql.startsWith('INSERT INTO shopee_api_calls')) {
							return { meta: { changes: 1, last_row_id: options.lastRowId } };
						}
						if (sql.includes("SET dispatch_state = 'sending'")) {
							return { meta: { changes: 1 } };
						}
						if (sql.startsWith('UPDATE shopee_api_calls')) {
							return { meta: { changes: options.updateChanges } };
						}
						return { meta: { changes: 0 } };
					}
				})
			};
		},
		async batch() {
			return [];
		}
	} as unknown as D1Database;
	return { db, events };
}

test('reserva com last_row_id inv�lido bloqueia a chamada e registra a falha', async () => {
	for (const lastRowId of [0, -1, 1.5, Number.NaN, null, undefined, Number.MAX_SAFE_INTEGER + 2]) {
		const { db, events } = fakeD1({ lastRowId, updateChanges: 1 });
		const control = createD1CallControl(db, 'test');
		const { fetcher, calls } = okFetcher();
		await assert.rejects(
			getProductOffers(credentials, query, fetcher, control),
			(error) => error instanceof ShopeeApiError && error.code === 'SHOPEE_CALL_CONTROL_UNAVAILABLE'
		);
		assert.equal(calls(), 0);
		assert.equal(control.counters.reserved, 0);
		assert.deepEqual(events, ['reserve_failed:invalid_reservation_id']);
	}
});

test('liquida��o sem linha pendente registra settle_failed e n�o autoriza novas chamadas', async () => {
	const { db, events } = fakeD1({ lastRowId: 7, updateChanges: 0 });
	const control = createD1CallControl(db, 'test');
	const { fetcher, calls } = okFetcher();
	await getProductOffers(credentials, query, fetcher, control);
	assert.equal(calls(), 1);
	assert.deepEqual(events, ['settle_failed:no_pending_row:success']);
	assert.equal(control.counters.reserved, 1);
});

const YEAR_MS = 365 * 24 * 3600 * 1000;
const MINUTE_MS = 60 * 1000;
const DAY_MS = 24 * 3600 * 1000;

function cleanupFakeD1(options: { batchFails?: boolean; insertFails?: boolean } = {}) {
	const state = { batches: 0, events: [] as string[] };
	const db = {
		prepare(sql: string) {
			const statement = {
				bind: (...args: unknown[]) => ({
					async run() {
						if (sql.startsWith('INSERT INTO shopee_api_control_events')) {
							state.events.push(String(args[0]));
							return { meta: { changes: 1 } };
						}
						if (sql.startsWith('INSERT INTO shopee_api_calls')) {
							if (options.insertFails) throw new Error('d1 down');
							return { meta: { changes: 1, last_row_id: 9 } };
						}
						return { meta: { changes: 1 } };
					}
				})
			};
			return statement;
		},
		async batch() {
			state.batches += 1;
			if (options.batchFails) throw new Error('cleanup failed');
			return [];
		}
	} as unknown as D1Database;
	return { db, state };
}

test('cleanupCallControl abandona reservas pending antigas e preserva as recentes', async () => {
	const platform = await createTestPlatformProxy();
	const db = platform.env.CANDIDATES_DB;
	const source = `cl-${crypto.randomUUID().slice(0, 8)}`;
	try {
		// Data fixa no ano 2000: a limpeza (global) s� alcan�a registros anteriores a ela,
		// portanto nunca afeta dados reais do banco local.
		const now = new Date('2000-06-01T12:00:00.000Z');
		const at = (offsetMs: number) => new Date(now.getTime() + offsetMs).toISOString();
		const insertCall = async (label: string, offsetMs: number, outcome = 'pending') => {
			const result = await db
				.prepare(
					'INSERT INTO shopee_api_calls (source, reserved_at, is_retry, outcome) VALUES (?, ?, 0, ?)'
				)
				.bind(`${source}:${label}`, at(offsetMs), outcome)
				.run();
			return Number(result.meta.last_row_id);
		};
		const insertEvent = (label: string, offsetMs: number) =>
			db
				.prepare(
					"INSERT INTO shopee_api_control_events (kind, source, occurred_at, detail) VALUES ('reserve_denied', ?, ?, NULL)"
				)
				.bind(`${source}:${label}`, at(offsetMs))
				.run();
		const outcomeOf = async (id: number) =>
			(await db
				.prepare('SELECT outcome, settled_at FROM shopee_api_calls WHERE id = ?')
				.bind(id)
				.first<{ outcome: string; settled_at: string | null }>()) ?? null;

		const stale = await insertCall('stale', -6 * MINUTE_MS);
		const recent = await insertCall('recent', -2 * MINUTE_MS);
		const settledOld = await insertCall('settled-old', -30 * MINUTE_MS, 'success');
		const expiredCall = await insertCall('expired', -8 * DAY_MS, 'success');
		const keptCall = await insertCall('kept', -6 * DAY_MS, 'success');
		await insertEvent('expired', -8 * DAY_MS);
		await insertEvent('kept', -6 * DAY_MS);

		await cleanupCallControl(db, now);

		const staleRow = await outcomeOf(stale);
		assert.equal(staleRow?.outcome, 'abandoned');
		assert.equal(staleRow?.settled_at, now.toISOString());
		assert.equal((await outcomeOf(recent))?.outcome, 'pending');
		assert.equal((await outcomeOf(settledOld))?.outcome, 'success');
		assert.equal(await outcomeOf(expiredCall), null);
		assert.equal((await outcomeOf(keptCall))?.outcome, 'success');

		const events = await db
			.prepare('SELECT source FROM shopee_api_control_events WHERE source LIKE ?')
			.bind(`${source}:%`)
			.all<{ source: string }>();
		assert.deepEqual(
			events.results.map((row) => row.source),
			[`${source}:kept`]
		);
	} finally {
		try {
			await db
				.prepare('DELETE FROM shopee_api_calls WHERE source LIKE ?')
				.bind(`${source}:%`)
				.run();
			await db
				.prepare('DELETE FROM shopee_api_control_events WHERE source LIKE ?')
				.bind(`${source}:%`)
				.run();
		} finally {
			await platform.dispose();
		}
	}
});

test('maybeCleanup: limpeza oportunista com intervalo de 6h (via reserve)', async () => {
	// Rel�gios injetados bem � frente dos usados nos outros testes (o estado � do m�dulo).
	const base = Date.now() + 30 * YEAR_MS;
	const { db, state } = cleanupFakeD1();
	const control = createD1CallControl(db, 'cleanup-throttle', {
		now: () => new Date(clockValue)
	});
	let clockValue = base;
	assert.equal((await control.reserve()).ok, true);
	assert.equal(state.batches, 1);
	clockValue = base + 5 * 60 * MINUTE_MS;
	assert.equal((await control.reserve()).ok, true);
	assert.equal(state.batches, 1);
	clockValue = base + 6 * 60 * MINUTE_MS + 1;
	assert.equal((await control.reserve()).ok, true);
	assert.equal(state.batches, 2);
});

test('falha na limpeza n�o bloqueia nem dispensa a reserva; sem reserva v�lida n�o h� HTTP', async () => {
	const base = Date.now() + 31 * YEAR_MS;
	const failing = cleanupFakeD1({ batchFails: true });
	let clockValue = base;
	const control = createD1CallControl(failing.db, 'cleanup-failure', {
		now: () => new Date(clockValue)
	});
	const { fetcher, calls } = okFetcher();
	await getProductOffers(credentials, query, fetcher, control);
	assert.equal(calls(), 1);
	assert.equal(control.counters.reserved, 1);
	assert.equal(failing.state.batches, 1);

	// A falha reinicia o controle de intervalo: a pr�xima reserva tenta limpar de novo.
	clockValue = base + MINUTE_MS;
	await getProductOffers(credentials, query, fetcher, control);
	assert.equal(failing.state.batches, 2);

	const broken = cleanupFakeD1({ batchFails: true, insertFails: true });
	const blockedControl = createD1CallControl(broken.db, 'cleanup-failure', {
		now: () => new Date(base + 2 * MINUTE_MS)
	});
	const before = calls();
	await assert.rejects(
		getProductOffers(credentials, query, fetcher, blockedControl),
		(error) => error instanceof ShopeeApiError && error.code === 'SHOPEE_CALL_CONTROL_UNAVAILABLE'
	);
	assert.equal(calls(), before);
	assert.equal(blockedControl.counters.reserved, 0);
	assert.deepEqual(broken.state.events, ['reserve_failed']);
});

test('maybeCleanup: o intervalo de limpeza e independente por banco D1', async () => {
	const base = Date.now() + 32 * YEAR_MS;
	const a = cleanupFakeD1();
	const b = cleanupFakeD1();
	const controlA = createD1CallControl(a.db, 'isolation-a', { now: () => new Date(base) });
	const controlB = createD1CallControl(b.db, 'isolation-b', {
		now: () => new Date(base + MINUTE_MS)
	});
	await controlA.reserve();
	await controlB.reserve();
	assert.equal(a.state.batches, 1);
	assert.equal(b.state.batches, 1);

	// Cada banco mantem seu proprio intervalo de 6h.
	await controlA.reserve();
	await controlB.reserve();
	assert.equal(a.state.batches, 1);
	assert.equal(b.state.batches, 1);

	const controlBLater = createD1CallControl(b.db, 'isolation-b', {
		now: () => new Date(base + 7 * 60 * MINUTE_MS)
	});
	await controlBLater.reserve();
	assert.equal(a.state.batches, 1);
	assert.equal(b.state.batches, 2);
});

test('maybeCleanup: instancias do mesmo banco nao repetem a limpeza dentro do intervalo', async () => {
	const base = Date.now() + 33 * YEAR_MS;
	const shared = cleanupFakeD1();
	const first = createD1CallControl(shared.db, 'same-db-1', { now: () => new Date(base) });
	const second = createD1CallControl(shared.db, 'same-db-2', {
		now: () => new Date(base + MINUTE_MS)
	});
	await first.reserve();
	await second.reserve();
	assert.equal(shared.state.batches, 1);
});

test('maybeCleanup: falha em um banco nao afeta o intervalo de outro', async () => {
	const base = Date.now() + 34 * YEAR_MS;
	const failing = cleanupFakeD1({ batchFails: true });
	const healthy = cleanupFakeD1();
	const failingControl = createD1CallControl(failing.db, 'fail-a', { now: () => new Date(base) });
	const healthyControl = createD1CallControl(healthy.db, 'fail-b', { now: () => new Date(base) });
	await failingControl.reserve();
	await healthyControl.reserve();
	await failingControl.reserve();
	await healthyControl.reserve();
	assert.equal(failing.state.batches, 2);
	assert.equal(healthy.state.batches, 1);
});
