/**
 * Controle central das chamadas HTTP à Shopee Affiliate API.
 *
 * Cada requisição HTTP GraphQL reserva uma vaga na janela móvel de uma hora no D1.
 * O orçamento é uma proteção interna configurável, não uma cota atribuída à Shopee.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const PENDING_STALE_MS = 5 * 60 * 1000;
const RETENTION_MS = 7 * DAY_MS;
const CLEANUP_INTERVAL_MS = 6 * HOUR_MS;
export const MAX_HOURLY_CALL_BUDGET = 100;

export type CallOutcome =
	| 'success'
	| 'rate_limited'
	| 'timeout'
	| 'transport_error'
	| 'http_error'
	| 'graphql_error'
	| 'invalid_response';

export type CallSettlement = { outcome: CallOutcome; httpStatus?: number; errorCode?: string };

export type CallReservation =
	| { ok: true; id: number | null }
	| { ok: false; reason: 'budget_exhausted' | 'control_unavailable' };

export interface ShopeeCallControl {
	reserve(): Promise<CallReservation>;
	/** Autoriza o envio apenas enquanto a reserva ainda pertence a este controle. */
	begin(reservationId: number | null): Promise<boolean>;
	/** Nunca lança: falhas de contabilização são registradas em best effort. */
	settle(reservationId: number | null, settlement: CallSettlement): Promise<void>;
	/** Controle derivado cujas reservas contam como retentativas; compartilha os contadores. */
	forRetry(): ShopeeCallControl;
	readonly counters: { reserved: number; retries: number };
}

// Throttle por banco: instancias que compartilham o mesmo D1 dividem o intervalo;
// bancos distintos sao independentes.
const lastCleanupByDb = new WeakMap<D1Database, number>();

async function recordControlEvent(
	db: D1Database,
	kind: 'reserve_denied' | 'reserve_failed' | 'settle_failed',
	source: string,
	detail: string | null,
	now: Date
): Promise<void> {
	try {
		await db
			.prepare(
				`INSERT INTO shopee_api_control_events (kind, source, occurred_at, detail)
				VALUES (?, ?, ?, ?)`
			)
			.bind(kind, source, now.toISOString(), detail)
			.run();
	} catch {
		console.error('Shopee API control event recording failed.');
	}
}

/** Marca reservas antigas sem desfecho como abandonadas e remove registros além da retenção. */
export async function cleanupCallControl(db: D1Database, now = new Date()): Promise<void> {
	await db.batch([
		db
			.prepare(
				`DELETE FROM shopee_api_calls WHERE outcome = 'pending' AND dispatch_state = 'reserved'
				AND reserved_at < ?`
			)
			.bind(new Date(now.getTime() - PENDING_STALE_MS).toISOString()),
		db
			.prepare(
				`UPDATE shopee_api_calls SET outcome = 'abandoned', settled_at = ? WHERE outcome = 'pending' AND reserved_at < ?`
			)
			.bind(now.toISOString(), new Date(now.getTime() - PENDING_STALE_MS).toISOString()),
		db
			.prepare(`DELETE FROM shopee_api_calls WHERE reserved_at < ?`)
			.bind(new Date(now.getTime() - RETENTION_MS).toISOString()),
		db
			.prepare(`DELETE FROM shopee_api_control_events WHERE occurred_at < ?`)
			.bind(new Date(now.getTime() - RETENTION_MS).toISOString())
	]);
}

async function maybeCleanup(db: D1Database, now: Date): Promise<void> {
	if (now.getTime() - (lastCleanupByDb.get(db) ?? 0) < CLEANUP_INTERVAL_MS) return;
	lastCleanupByDb.set(db, now.getTime());
	try {
		await cleanupCallControl(db, now);
	} catch {
		lastCleanupByDb.delete(db);
		console.error('Shopee API control cleanup failed.');
	}
}

export function createD1CallControl(
	db: D1Database,
	source: string,
	options: { now?: () => Date } = {}
): ShopeeCallControl {
	const clock = options.now ?? (() => new Date());
	const counters = { reserved: 0, retries: 0 };
	const owners = new Map<number, string>();
	const build = (isRetry: boolean): ShopeeCallControl => ({
		counters,
		forRetry: () => build(true),
		async reserve() {
			const now = clock();
			try {
				await maybeCleanup(db, now);
				await db.prepare(`DELETE FROM shopee_api_calls
					WHERE outcome = 'pending' AND dispatch_state = 'reserved' AND reserved_at < ?`)
					.bind(new Date(now.getTime() - PENDING_STALE_MS).toISOString()).run();
				const cutoff = new Date(now.getTime() - HOUR_MS).toISOString();
				const owner = crypto.randomUUID();
				const result = await db
					.prepare(`INSERT INTO shopee_api_calls (source, reserved_at, is_retry, reservation_owner, dispatch_state)
						SELECT ?, ?, ?, ?, 'reserved' FROM monitor_settings
						WHERE id = 1 AND typeof(hourly_call_budget) = 'integer' AND hourly_call_budget BETWEEN 1 AND 2000
						AND (SELECT COUNT(*) FROM shopee_api_calls WHERE reserved_at > ?)
							+ (SELECT COALESCE(SUM(calls), 0) FROM shopee_api_usage WHERE occurred_at > ?) < MIN(hourly_call_budget, ${MAX_HOURLY_CALL_BUDGET})`)
					.bind(source, now.toISOString(), isRetry ? 1 : 0, owner, cutoff, cutoff)
					.run();
				if (!result.meta.changes) {
					const valid = await db.prepare(`SELECT 1 AS valid FROM monitor_settings
						WHERE id = 1 AND typeof(hourly_call_budget) = 'integer' AND hourly_call_budget BETWEEN 1 AND 2000`)
						.first<{ valid: number }>();
					if (!valid) {
						await recordControlEvent(db, 'reserve_failed', source, 'settings_unavailable', now);
						return { ok: false, reason: 'control_unavailable' };
					}
					await recordControlEvent(db, 'reserve_denied', source, 'budget_exhausted', now);
					return { ok: false, reason: 'budget_exhausted' };
				}
				const rowId = Number(result.meta.last_row_id);
				if (!Number.isSafeInteger(rowId) || rowId <= 0) {
					// Sem identificador, o chamador não pode autorizar o envio desta reserva.
					await db.prepare(`DELETE FROM shopee_api_calls WHERE reservation_owner = ?
						AND outcome = 'pending' AND dispatch_state = 'reserved'`).bind(owner).run();
					await recordControlEvent(db, 'reserve_failed', source, 'invalid_reservation_id', now);
					return { ok: false, reason: 'control_unavailable' };
				}
				owners.set(rowId, owner);
				counters.reserved += 1;
				if (isRetry) counters.retries += 1;
				return { ok: true, id: rowId };
			} catch {
				await recordControlEvent(db, 'reserve_failed', source, null, now);
				return { ok: false, reason: 'control_unavailable' };
			}
		},
		async begin(reservationId) {
			if (reservationId === null) return false;
			const now = clock();
			try {
				const owner = owners.get(reservationId);
				if (!owner) return false;
				const result = await db.prepare(
					`UPDATE shopee_api_calls SET dispatch_state = 'sending', reserved_at = ?
					WHERE id = ? AND reservation_owner = ? AND outcome = 'pending'
					AND dispatch_state = 'reserved' AND reserved_at >= ?`
				).bind(now.toISOString(), reservationId, owner,
					new Date(now.getTime() - PENDING_STALE_MS).toISOString()).run();
				if (result.meta.changes === 1) return true;
				await recordControlEvent(db, 'reserve_failed', source, 'dispatch_not_authorized', now);
				return false;
			} catch {
				await recordControlEvent(db, 'reserve_failed', source, 'dispatch_failed', now);
				return false;
			}
		},
		async settle(reservationId, settlement) {
			if (reservationId === null) return;
			try {
				const owner = owners.get(reservationId);
				if (!owner) {
					await recordControlEvent(db, 'settle_failed', source, `no_pending_row:${settlement.outcome}`, clock());
					return;
				}
				const result = await db
					.prepare(
						`UPDATE shopee_api_calls SET outcome = ?, http_status = ?, error_code = ?, settled_at = ?
						WHERE id = ? AND reservation_owner = ? AND outcome = 'pending'`
					)
					.bind(
						settlement.outcome,
						settlement.httpStatus ?? null,
						settlement.errorCode ?? null,
						clock().toISOString(),
						reservationId,
						owner
					)
					.run();
				if (result.meta.changes !== 1) {
					await recordControlEvent(
						db,
						'settle_failed',
						source,
						`no_pending_row:${settlement.outcome}`,
						clock()
					);
				}
			} catch {
				await recordControlEvent(db, 'settle_failed', source, settlement.outcome, clock());
			}
		}
	});
	return build(false);
}

/** Controle em memória para testes unitários (sem D1). */
export function createMemoryCallControl(options: { budget: number }): ShopeeCallControl & {
	readonly settlements: CallSettlement[];
	readonly retryFlags: boolean[];
} {
	const counters = { reserved: 0, retries: 0 };
	const settlements: CallSettlement[] = [];
	const retryFlags: boolean[] = [];
	const build = (isRetry: boolean): ShopeeCallControl => ({
		counters,
		forRetry: () => build(true),
		async reserve() {
			if (counters.reserved >= options.budget) return { ok: false, reason: 'budget_exhausted' };
			counters.reserved += 1;
			if (isRetry) counters.retries += 1;
			retryFlags.push(isRetry);
			return { ok: true, id: counters.reserved };
		},
		async begin() {
			return true;
		},
		async settle(_id, settlement) {
			settlements.push(settlement);
		}
	});
	return Object.assign(build(false), { settlements, retryFlags });
}
