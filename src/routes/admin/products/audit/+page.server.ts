import { env } from 'cloudflare:workers';
import { fail, redirect } from '@sveltejs/kit';
import type { Actions, PageServerLoad } from './$types';
import { ADMIN_SESSION_COOKIE, isAdminSessionValid, isSameOrigin } from '../../../../lib/server/admin-auth';
import { cancelPriceJob, getPriceJob, getPriceResults, resumeAndProcessPriceJob, setPriceJobPaused, startAndProcessPriceJob } from '../../../../lib/server/shopee/price-update';

const headers = { 'cache-control': 'private, no-store', 'x-content-type-options': 'nosniff' };

export const load: PageServerLoad = async ({ cookies, setHeaders, url }) => {
	setHeaders(headers);
	if (!(await isAdminSessionValid(cookies.get(ADMIN_SESSION_COOKIE), env))) redirect(303, '/admin/login');
	if (!env.CANDIDATES_DB) return { state: 'unavailable' as const };
	try {
		const job = await getPriceJob(env.CANDIDATES_DB);
		const requestedPage = Number(url.searchParams.get('page'));
		const totalResults = job ? job.valid + job.corrected + job.failed : 0;
		const pages = Math.max(1, Math.ceil(totalResults / 50));
		const page = Number.isSafeInteger(requestedPage) && requestedPage > 0
			? Math.min(requestedPage, pages) : 1;
		return { state: 'ready' as const, job, page, pages,
			results: job ? await getPriceResults(env.CANDIDATES_DB, job.id, page) : [] };
	} catch (error) {
		console.error('Price job read failed:', error);
		return { state: 'unavailable' as const };
	}
};

async function guard(cookies: { get(name: string): string | undefined }, request: Request) {
	if (!(await isAdminSessionValid(cookies.get(ADMIN_SESSION_COOKIE), env))) return fail(401, { message: 'Sessão inválida.' });
	if (!isSameOrigin(request)) return fail(403, { message: 'Origem inválida.' });
	if (!env.CANDIDATES_DB) return fail(503, { message: 'Banco indisponível.' });
	return null;
}

export const actions: Actions = {
        start: async ({ cookies, request, setHeaders }) => {
                setHeaders(headers);
                const error = await guard(cookies, request);
                if (error) return error;
                const form = await request.formData();
                const quantity = Number(form.get('quantity'));
                const interval = Number(form.get('interval'));
                const intervalUnit = form.get('intervalUnit');
                if (intervalUnit !== 'seconds' && intervalUnit !== 'minutes') {
                        return fail(400, { message: 'Unidade de intervalo inválida.' });
                }
                try {
                        await startAndProcessPriceJob(env.CANDIDATES_DB!, env, quantity, interval, {}, intervalUnit);
                        const job = await getPriceJob(env.CANDIDATES_DB!);
                        return { message: job?.selected ? 'Processamento solicitado. Acompanhe os resultados abaixo.' : 'Nenhum produto foi selecionado.' };
                } catch (error) {
                        if (error instanceof RangeError) return fail(400, { message: error.message });
                        console.error('Price job start failed:', error);
                        return fail(500, { message: 'Não foi possível iniciar. Verifique a execução atual e a disponibilidade do banco.' });
                }
        },	cancel: async ({ cookies, request, setHeaders }) => {
	        setHeaders(headers);
	        const error = await guard(cookies, request);
	        if (error) return error;
	        try {
	                await cancelPriceJob(env.CANDIDATES_DB!);
	                return { message: 'Execução cancelada. Os resultados já processados foram preservados.' };
	        } catch (error) {
	                console.error('Price job cancellation failed:', error);
	                return fail(409, { message: 'Não foi possível cancelar. Verifique se ainda existe uma execução ativa.' });
	        }
	},
	pause: async ({ cookies, request, setHeaders }) => {
		setHeaders(headers);
		const error = await guard(cookies, request);
		if (error) return error;
		const form = await request.formData();
		try {
			if (form.get('paused') === '1') {
				await setPriceJobPaused(env.CANDIDATES_DB!, true);
				return { message: 'Execução pausada.' };
			}
			await resumeAndProcessPriceJob(env.CANDIDATES_DB!, env);
			return { message: 'Execução retomada, respeitando o intervalo e as próximas tentativas.' };
		} catch (error) {
			console.error('Price job pause failed:', error);
			return fail(500, { message: 'Não foi possível alterar o estado da execução.' });
		}
	}
};
