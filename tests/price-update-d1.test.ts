import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTestPlatformProxy } from './helpers/d1.ts';
import { getProductById, insertProduct } from '../src/lib/server/product-store.ts';
import { loadFeed } from '../src/lib/server/feed.ts';
import { cancelPriceJob, getPriceJob, getPriceResults, processPriceJob, resumeAndProcessPriceJob, setPriceJobPaused, startAndProcessPriceJob, startPriceJob } from '../src/lib/server/shopee/price-update.ts';
import { handleScheduled } from '../src/lib/server/scheduled.ts';
import { env } from '../scripts/cloudflare-workers-stub.mjs';
import { GET as getProducts } from '../src/routes/api/produtos/+server.ts';
import { load as loadCatalog } from '../src/routes/catalogo/+page.server.ts';
import { actions, load as loadAdminPrices } from '../src/routes/admin/products/audit/+page.server.ts';
import { createAdminSession } from '../src/lib/server/admin-auth.ts';

const credentials = { SHOPEE_APP_ID: 'test', SHOPEE_APP_SECRET: 'test' };
const now = new Date('2030-01-01T00:00:00.000Z');
const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
const response = (price: string): typeof fetch => async (_input, init) => {
	const query = (JSON.parse(String(init?.body)) as { query: string }).query;
	const itemId = /itemId:\s*(\d+)/.exec(query)?.[1];
	return Response.json({ data: { offers: { nodes: [{
		itemId, shopId: '123', productName: 'Produto casa', priceMin: price, priceMax: price
	}], pageInfo: { page: 1, limit: 1, hasNextPage: false } } } });
};

async function withDb(fn: (db: D1Database) => Promise<void>) {
	const platform = await createTestPlatformProxy();
	try {
		for (const id of ['101', '102']) await insertProduct(platform.env.CANDIDATES_DB, {
			id, name: 'Produto casa', category: 'Casa', price: 40,
			image: 'https://example.com/image.jpg', url: `https://shopee.com.br/product/123/${id}`
		});
		await fn(platform.env.CANDIDATES_DB);
	} finally { await platform.dispose(); }
}

test('aÃ§Ãµes iniciam, pausam e retomam; reload recupera resultados reais', async () => {
	await withDb(async (db) => {
		await insertProduct(db, { id: '103', name: 'Produto casa', category: 'Casa', price: 40,
			image: 'https://example.com/image.jpg', url: 'https://shopee.com.br/product/123/103' });
		const previousEnv = { ...env };
		const originalFetch = globalThis.fetch;
		Object.assign(env, credentials, { CANDIDATES_DB: db, ADMIN_USERNAME: 'test',
			ADMIN_PASSWORD: 'p'.repeat(32), ADMIN_SESSION_SECRET: 's'.repeat(32) });
		let calls = 0;
		globalThis.fetch = async (input, init) => {
			calls++;
			return response(calls === 1 ? '40' : '25')(input, init);
		};
		try {
			const token = await createAdminSession(env.ADMIN_SESSION_SECRET);
			const cookies = { get: () => token };
			const request = (fields: Record<string, string>) => new Request('https://example.com/admin/products/audit',
				{ method: 'POST', headers: { origin: 'https://example.com' }, body: new URLSearchParams(fields) });
			const event = (fields: Record<string, string>) => ({ cookies, request: request(fields), setHeaders: () => {} }) as never;
			await actions.start(event({ quantity: '3', interval: '1', intervalUnit: 'minutes' }));
			assert.equal(calls, 1);
			assert.equal((await getPriceJob(db))?.valid, 1);
			await actions.pause(event({ paused: '1' }));
			await processPriceJob(db, credentials, { fetcher: response('10') });
			assert.equal((await getPriceJob(db))?.completed, 1);
			await db.prepare("UPDATE price_update_jobs SET next_run_at = '2000-01-01T00:00:00.000Z'").run();
			await actions.pause(event({ paused: '0' }));
			assert.equal(calls, 2);
			assert.equal((await getProductById(db, '102'))?.price, 25);
			await db.prepare("UPDATE price_update_jobs SET next_run_at = '2000-01-01T00:00:00.000Z'").run();
			await processPriceJob(db, credentials, { fetcher: async () => { throw new Error('network'); } });
			assert.equal((await getProductById(db, '103'))?.price, 40);
			const loadEvent = { cookies, setHeaders: () => {}, url: new URL('https://example.com/admin/products/audit') } as never;
			const page = await loadAdminPrices(loadEvent);
			const reloaded = await loadAdminPrices(loadEvent);
			assert.equal(page.state, 'ready');
			assert.equal(reloaded.state, 'ready');
			if (page.state !== 'ready' || reloaded.state !== 'ready') throw new Error('Painel indisponÃ­vel');
			assert.deepEqual(page.results, reloaded.results);
			assert.equal(page.job?.completed, 2);
			assert.equal(page.job?.pending, 1);
			assert.equal(page.job?.valid, 1);
			assert.equal(page.job?.corrected, 1);
			assert.equal(page.job?.failed, 1);
			const valid = page.results.find((item) => item.product_id === '101');
			const corrected = page.results.find((item) => item.product_id === '102');
			const failed = page.results.find((item) => item.product_id === '103');
			assert.deepEqual([valid?.result, valid?.catalog_price, valid?.api_price, valid?.price_applied], ['valid', 40, 40, 0]);
			assert.deepEqual([corrected?.result, corrected?.catalog_price, corrected?.api_price, corrected?.price_applied], ['corrected', 40, 25, 1]);
			assert.equal(failed?.result, 'error');
			assert.match(failed?.last_error ?? '', /Shopee/);
			assert.equal(failed?.status, 'pending');
			assert.equal(failed?.price_applied, 0);
			assert.equal(corrected?.name, 'Produto casa');
			assert.equal(corrected?.image, 'https://example.com/image.jpg');
		} finally {
			globalThis.fetch = originalFetch;
			Object.assign(env, previousEnv);
		}
	});
});

test('cancelamento preserva resultados, bloqueia pendentes e libera novo job', async () => {
        await withDb(async (db) => {
                await startPriceJob(db, 2, 1, now);
                await processPriceJob(db, credentials, { now: () => now, fetcher: response('30') });

                const original = await getPriceJob(db);
                assert.ok(original);
                assert.equal(original.completed, 1);
                assert.equal(original.pending, 1);
                assert.equal((await getProductById(db, '101'))?.price, 30);
                assert.equal((await getPriceResults(db, original.id)).length, 1);

                await cancelPriceJob(db, later(1));

                const cancelled = await getPriceJob(db);
                assert.equal(cancelled?.status, 'completed');
                assert.equal(cancelled?.cancelled_at, later(1).toISOString());
                assert.equal(cancelled?.pending, 1);
                assert.equal((await getPriceResults(db, original.id)).length, 1);

                let calls = 0;
                await processPriceJob(db, credentials, {
                        now: () => later(2),
                        fetcher: async () => {
                                calls++;
                                return response('10')(new Request('https://example.com'), {});
                        }
                });
                assert.equal(calls, 0);
                assert.equal((await getProductById(db, '102'))?.price, 40);

                await startPriceJob(db, 1, 1, later(3));
                const next = await getPriceJob(db);
                assert.ok(next);
                assert.ok(next.id > original.id);
                assert.equal(next.status, 'running');
        });
});
test('cancelamento durante consulta impede gravaÃ§Ã£o da resposta atrasada', async () => {
        await withDb(async (db) => {
                await startPriceJob(db, 1, 1, now);
                let notify = () => {};
                const started = new Promise<void>((resolve) => { notify = resolve; });
                let release = () => {};
                const wait = new Promise<void>((resolve) => { release = resolve; });

                const processing = processPriceJob(db, credentials, {
                        now: () => now,
                        fetcher: async (input, init) => {
                                notify();
                                await wait;
                                return response('10')(input, init);
                        }
                });

                await started;
                try {
                        await cancelPriceJob(db, later(1));
                } finally {
                        release();
                        await processing;
                }

                const job = await getPriceJob(db);
                assert.equal(job?.cancelled_at, later(1).toISOString());
                assert.equal((await getProductById(db, '101'))?.price, 40);
                assert.deepEqual(await getPriceResults(db, job!.id), []);
                assert.equal(job?.pending, 1);
        });
});
test('intervalo tambÃ©m vale apÃ³s falha, pausa e retomada', async () => {
	await withDb(async (db) => {
		let calls = 0;
		const failure: typeof fetch = async () => { calls++; throw new Error('network'); };
		await startAndProcessPriceJob(db, credentials, 2, 10, { now: () => now, fetcher: failure });
		assert.equal(calls, 1);
		await setPriceJobPaused(db, true);
		await resumeAndProcessPriceJob(db, credentials, { now: () => later(1), fetcher: failure });
		assert.equal(calls, 1);
		await processPriceJob(db, credentials, { now: () => later(9), fetcher: failure });
		assert.equal(calls, 1);
		await processPriceJob(db, credentials, { now: () => later(10), fetcher: response('40') });
		assert.equal((await getProductById(db, '101'))?.price, 40);
		assert.equal((await getPriceJob(db))?.valid, 1);
		const job = await getPriceJob(db);
		assert.ok(job);
		assert.equal((await getPriceResults(db, job.id))[0]?.result, 'valid');
	});
});

test('pausa e retomada antes da resposta antiga nÃ£o permitem gravaÃ§Ã£o obsoleta', async () => {
	await withDb(async (db) => {
		await startPriceJob(db, 1, 1, now);
		let notify = () => {};
		const started = new Promise<void>((resolve) => { notify = resolve; });
		let release = () => {};
		const wait = new Promise<void>((resolve) => { release = resolve; });
		const old = processPriceJob(db, credentials, { now: () => now, fetcher: async (input, init) => {
			notify();
			await wait;
			return response('10')(input, init);
		} });
		await started;
		try {
			await setPriceJobPaused(db, true);
			await resumeAndProcessPriceJob(db, credentials, { now: () => later(2), fetcher: response('25') });
		} finally {
			release();
			await old;
		}
		const job = await getPriceJob(db);
		assert.ok(job);
		assert.equal((await getProductById(db, '101'))?.price, 25);
		assert.deepEqual((await getPriceResults(db, job.id)).map((item) => [item.result, item.api_price, item.price_applied]),
			[['corrected', 25, 1]]);
	});
});

test('resultados paginados exibem somente itens efetivamente processados', async () => {
	await withDb(async (db) => {
		await startPriceJob(db, 2, 1, now);
		await processPriceJob(db, credentials, { now: () => now, fetcher: response('40') });
		const job = await getPriceJob(db);
		assert.ok(job);
		assert.deepEqual((await getPriceResults(db, job.id)).map((item) => item.product_id), ['101']);
		assert.deepEqual(await getPriceResults(db, job.id, 2), []);
	});
});

test('identidade divergente e pÃ¡gina ambÃ­gua nunca alteram preÃ§o', async () => {
	await withDb(async (db) => {
		await startPriceJob(db, 1, 1, now);
		const offer = { itemId: '999', shopId: '123', productName: 'Produto casa', priceMin: '10', priceMax: '10' };
		const mocked = (nodes: object[], hasNextPage: boolean): typeof fetch => async () =>
			Response.json({ data: { offers: { nodes, pageInfo: { page: 1, limit: 1, hasNextPage } } } });
		await processPriceJob(db, credentials, { now: () => now, fetcher: mocked([offer], false) });
		assert.equal((await getProductById(db, '101'))?.price, 40);
		await processPriceJob(db, credentials, { now: () => later(6), fetcher: mocked([{ ...offer, itemId: '101' }], true) });
		assert.equal((await getProductById(db, '101'))?.price, 40);
		const job = await getPriceJob(db);
		assert.ok(job);
		assert.equal(job.failed, 1);
		assert.equal((await getPriceResults(db, job.id))[0]?.price_applied, 0);
	});
});

test('preÃ§o corrigido chega Ã  API pÃºblica e ao carregamento do catÃ¡logo', async () => {
	await withDb(async (db) => {
		await db.prepare('UPDATE products SET category = ?, previous_price = ? WHERE id = ?').bind('Eletr\u00f4nicos', 30, '101').run();
		await startPriceJob(db, 1, 1, now);
		await processPriceJob(db, credentials, { now: () => now, fetcher: response('20') });
		const previousDb = env.CANDIDATES_DB;
		env.CANDIDATES_DB = db;
		try {
			const request = { url: new URL('https://example.com/'), setHeaders: () => {} } as never;
			const api = await getProducts(request);
			const items = await api.json() as { id: string; price: number }[];
			assert.equal(items.find((item) => item.id === '101')?.price, 20);
			assert.equal(api.headers.get('cache-control'), 'no-store');
			const catalog = await loadCatalog(request);
			assert.equal(catalog.items.find((item) => item.id === '101')?.price, 20);
		} finally {
			env.CANDIDATES_DB = previousDb;
		}
	});
});

test('preÃ§os sÃ£o persistidos no catÃ¡logo, execuÃ§Ã£o retoma e nÃ£o repete produtos', async () => {
	await withDb(async (db) => {
		await startPriceJob(db, 2, 1, now);
		await Promise.all([processPriceJob(db, credentials, { now: () => now, fetcher: response('30') }),
			processPriceJob(db, credentials, { now: () => now, fetcher: response('30') })]);
		assert.equal((await getPriceJob(db))?.completed, 1);
		assert.equal((await getProductById(db, '101'))?.price, 30);
		assert.equal((await loadFeed(db, { demo: false })).products.find((p) => p.id === '101')?.price, 30);
		await setPriceJobPaused(db, true, later(1));
		await processPriceJob(db, credentials, { now: () => later(1), fetcher: response('20') });
		assert.equal((await getPriceJob(db))?.completed, 1);
		await setPriceJobPaused(db, false, later(2));
		await processPriceJob(db, credentials, { now: () => later(2), fetcher: response('40') });
		assert.equal((await getPriceJob(db))?.status, 'completed');
		assert.equal((await getProductById(db, '102'))?.price, 40);
		assert.equal((await getProductById(db, '102'))?.previousPrice, undefined);
	});
});

test('falha preserva preÃ§o e pode ser repetida apÃ³s interrupÃ§Ã£o', async () => {
	await withDb(async (db) => {
		await startPriceJob(db, 1, 1, now);
		await processPriceJob(db, credentials, { now: () => now, fetcher: async () => { throw new Error('network'); } });
		assert.equal((await getProductById(db, '101'))?.price, 40);
		assert.equal((await getPriceJob(db))?.failed, 1);
		await processPriceJob(db, credentials, { now: () => later(6), fetcher: response('25') });
		assert.equal((await getPriceJob(db))?.status, 'completed');
		assert.equal((await getProductById(db, '101'))?.price, 25);
		await startPriceJob(db, 1, 1, later(7));
		await processPriceJob(db, credentials, { now: () => later(7), fetcher: response('22') });
		assert.equal((await getProductById(db, '101'))?.price, 25);
		assert.equal((await getProductById(db, '102'))?.price, 22);
	});
});

	test('resultado incompleto nÃ£o altera preÃ§o e reserva expirada Ã© recuperada', async () => {
		await withDb(async (db) => {
			await startPriceJob(db, 1, 1, now);
			await db.prepare(`UPDATE price_update_items SET status = 'processing', token = 'abandoned', claimed_at = ?`)
				.bind(now.toISOString()).run();
			await processPriceJob(db, credentials, { now: () => later(4), fetcher: async () => Response.json({
				data: { offers: { nodes: [], pageInfo: { page: 1, limit: 1, hasNextPage: false } } }
			}) });
			assert.equal((await getProductById(db, '101'))?.price, 40);
			assert.equal((await getPriceJob(db))?.failed, 1);
			await processPriceJob(db, credentials, { now: () => later(10), fetcher: response('21') });
			assert.equal((await getProductById(db, '101'))?.price, 21);
			assert.equal((await getPriceJob(db))?.status, 'completed');
		});
	});

	test('pausa durante consulta impede gravaÃ§Ã£o pelo processo antigo', async () => {
		await withDb(async (db) => {
			await startPriceJob(db, 1, 1, now);
			const offer = response('19');
			const fetcher: typeof fetch = async (input, init) => {
				await setPriceJobPaused(db, true, now);
				return offer(input, init);
			};
			await processPriceJob(db, credentials, { now: () => now, fetcher });
			assert.equal((await getProductById(db, '101'))?.price, 40);
			assert.equal((await getPriceJob(db))?.status, 'paused');
			await setPriceJobPaused(db, false, later(6));
			await processPriceJob(db, credentials, { now: () => later(6), fetcher: response('19') });
			assert.equal((await getProductById(db, '101'))?.price, 19);
		});
	});

test('identificador conflitante nÃ£o consulta nem altera o preÃ§o', async () => {
		await withDb(async (db) => {
			await db.prepare('UPDATE products SET item_id = ?, shop_id = ? WHERE id = ?').bind('999', '123', '101').run();
			await startPriceJob(db, 1, 1, now);
			let called = false;
			await processPriceJob(db, credentials, { now: () => now, fetcher: async () => {
				called = true;
				return new Response();
			} });
			assert.equal(called, false);
			assert.equal((await getProductById(db, '101'))?.price, 40);
			assert.equal((await getPriceJob(db))?.failed, 1);
		});
});

test('preÃ§o mÃ¡ximo ausente nÃ£o apaga valor existente', async () => {
		await withDb(async (db) => {
			await db.prepare('UPDATE products SET price_max = ? WHERE id = ?').bind(60, '101').run();
			await startPriceJob(db, 1, 1, now);
			await processPriceJob(db, credentials, { now: () => now, fetcher: async () => Response.json({
				data: { offers: { nodes: [{ itemId: '101', shopId: '123', productName: 'Produto casa', priceMin: '25' }],
					pageInfo: { page: 1, limit: 1, hasNextPage: false } } }
			}) });
			assert.equal((await getProductById(db, '101'))?.price, 40);
			assert.equal((await getProductById(db, '101'))?.priceMax, 60);
			assert.equal((await getPriceJob(db))?.failed, 1);
		});
});

		test('resposta atrasada de uma reserva vencida nÃ£o sobrescreve retomada concorrente', async () => {
			await withDb(async (db) => {
				await startPriceJob(db, 1, 1, now);
				let notifyStarted: () => void = () => {};
				const started = new Promise<void>((resolve) => { notifyStarted = resolve; });
				let release: () => void = () => {};
				const gate = new Promise<void>((resolve) => { release = resolve; });
				const slow: typeof fetch = async (input, init) => {
					notifyStarted();
					await gate;
					return response('10')(input, init);
				};
				const old = processPriceJob(db, credentials, { now: () => now, fetcher: slow });
				await started;
				try {
					await processPriceJob(db, credentials, { now: () => later(4), fetcher: response('25') });
				} finally {
					release();
					await old;
				}
				assert.equal((await getProductById(db, '101'))?.price, 25);
				assert.equal((await getPriceJob(db))?.completed, 1);
			});
		});

		test('erro na finalizaÃ§Ã£o reverte preÃ§o e permite retomada', async () => {
			await withDb(async (db) => {
				await startPriceJob(db, 1, 1, now);
				await db.prepare(`CREATE TRIGGER fail_completion BEFORE UPDATE OF status ON price_update_items
					WHEN NEW.status = 'done' BEGIN SELECT RAISE(ABORT, 'simulated failure'); END`).run();
				await processPriceJob(db, credentials, { now: () => now, fetcher: response('20') });
				assert.equal((await getProductById(db, '101'))?.price, 40);
				assert.equal((await getPriceJob(db))?.failed, 1);
				await db.prepare('DROP TRIGGER fail_completion').run();
				await processPriceJob(db, credentials, { now: () => later(6), fetcher: response('20') });
				assert.equal((await getProductById(db, '101'))?.price, 20);
				assert.equal((await getPriceJob(db))?.completed, 1);
			});
		});

			test('disparo agendado continua a execuÃ§Ã£o persistida', async () => {
				await withDb(async (db) => {
					await startPriceJob(db, 1, 1, now);
					const promises: Promise<unknown>[] = [];
					await handleScheduled({ CANDIDATES_DB: db, ...credentials },
						{ waitUntil: (promise) => { promises.push(promise); } },
						{ now: () => now, fetcher: response('27') });
					await Promise.all(promises);
					assert.equal(promises.length, 1);
					assert.equal((await getProductById(db, '101'))?.price, 27);
					assert.equal((await getPriceJob(db))?.status, 'completed');
				});
			});

test('intervalo em segundos respeita a espera entre produtos', async () => {
        await withDb(async (db) => {
                let calls = 0;
                const fetcher: typeof fetch = async (input, init) => {
                        calls++;
                        return response('40')(input, init);
                };

                await startAndProcessPriceJob(db, credentials, 2, 15, { now: () => now, fetcher }, 'seconds');
                assert.equal(calls, 1);
                assert.equal((await getPriceJob(db))?.interval_seconds, 15);

                await processPriceJob(db, credentials, {
                        now: () => new Date(now.getTime() + 14_000), fetcher
                });
                assert.equal(calls, 1);

                await processPriceJob(db, credentials, {
                        now: () => new Date(now.getTime() + 15_000), fetcher
                });
                assert.equal(calls, 2);
        });
});