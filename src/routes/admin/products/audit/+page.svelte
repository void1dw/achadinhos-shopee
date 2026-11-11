<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { resolve } from '$app/paths';
	import type { ActionData, PageData } from './$types';
	let { data, form }: { data: PageData; form: ActionData } = $props();
	const money = (value: number | null, max: number | null) => {
		if (value === null) return 'Não informado';
		const formatted = value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
		return max !== null && max > value
			? `${formatted} – ${max.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`
			: formatted;
	};
	$effect(() => {
		const timer = setInterval(() => void invalidateAll(), 15000);
		return () => clearInterval(timer);
	});
        const confirmCancel = (event: SubmitEvent) => {
                if (!confirm('Cancelar esta execução? Os resultados já processados serão preservados.')) {
                        event.preventDefault();
                }
        };
</script>

<svelte:head><title>Atualizar preços | Administração</title><meta name="robots" content="noindex, nofollow" /></svelte:head>
<main class="min-h-screen bg-lia-cream p-6">
	<div class="mx-auto max-w-3xl rounded-3xl bg-white p-6 shadow-sm">
		<a href={resolve('/admin')} class="text-sm font-bold text-lia-orange">← Painel admin</a>
		<h1 class="mt-4 text-2xl font-black text-lia-navy">Atualizar preços</h1>
		<p class="mt-2 text-sm text-lia-muted">Consulta a Shopee e atualiza o catálogo quando o preço confirmado for diferente. A execução continua no servidor.</p>
		{#if data.state !== 'ready'}
			<p role="alert" class="mt-4 text-red-800">Banco indisponível. Verifique as migrations locais.</p>
		{:else}
			{@const job = data.job}
			{#if form?.message}<p role="status" class="mt-4 text-sm">{form.message}</p>{/if}
			{#if job}
				<div class="mt-5 rounded-xl bg-lia-cream p-4">
					<p class="font-bold">{job.completed} de {job.selected} produtos concluídos</p>
					<progress class="w-full" value={job.completed} max={Math.max(job.selected, 1)}></progress>
					<p class="text-sm">{job.cancelled_at ? 'Cancelado' : job.status === 'running' ? 'Em andamento' : job.status === 'paused' ? 'Pausado' : 'Concluído'}
						{#if job.failed} · {job.failed} {job.cancelled_at ? 'erros registrados' : 'aguardando nova tentativa'}{/if}</p>
					<p class="mt-2 text-sm"><span class="text-green-700">Válidos: {job.valid}</span> · <span class="text-blue-700">Corrigidos: {job.corrected}</span> · <span class="text-red-700">Erros: {job.failed}</span> · {job.cancelled_at ? 'Não processados' : 'Pendentes'}: {job.pending}</p>
					{#if job.completed > job.valid + job.corrected}<p class="text-sm">Detalhes de verificações anteriores à atualização não estão disponíveis.</p>{/if}
					{#if job.selected < job.requested}<p class="text-sm">Fim do catálogo: foram selecionados {job.selected} dos {job.requested} produtos solicitados.</p>{/if}
				</div>
				{#if data.results.length}
					<ul class="mt-4 space-y-3" aria-label="Resultados dos produtos">
						{#each data.results as item (item.product_id)}
							<li class="flex gap-3 rounded-xl border p-3">
								{#if item.image}<img src={item.image} alt="" class="h-16 w-16 shrink-0 rounded-lg object-cover" loading="lazy" />{/if}
								<div class="min-w-0 text-sm">
									<p class="font-bold">{item.name}</p>
									<p class:text-green-700={item.result === 'valid'} class:text-blue-700={item.result === 'corrected'} class:text-red-700={item.result === 'error'} class="font-bold">
										{item.result === 'valid' ? 'VÁLIDO' : item.result === 'corrected' ? 'CORRIGIDO' : 'ERRO'}
									</p>
									<p>Preço no catálogo: {money(item.catalog_price, item.catalog_price_max)}</p>
									<p>Preço Shopee: {money(item.api_price, item.api_price_max)}</p>
									<p>Atualização no banco: {item.price_applied ? 'aplicada' : 'não aplicada'}</p>
									{#if item.result === 'error'}<p class="text-red-700">{item.last_error} · {item.status === 'processing' ? 'Nova tentativa em andamento' : 'Nova tentativa pendente'}</p>{/if}
								</div>
							</li>
						{/each}
					</ul>
					{#if data.pages > 1}
						<nav class="mt-4 flex gap-4 text-sm" aria-label="Páginas de resultados">
							{#if data.page > 1}<a href="?page={data.page - 1}">Anterior</a>{/if}
							<span>Página {data.page} de {data.pages}</span>
							{#if data.page < data.pages}<a href="?page={data.page + 1}">Próxima</a>{/if}
						</nav>
					{/if}
				{/if}
			{/if}
			{#if job && job.status !== 'completed'}
				<div class="mt-4 flex flex-wrap gap-3">
				        <form method="POST" action="?/pause" use:enhance>
				                <input type="hidden" name="paused" value={job.status === 'running' ? '1' : '0'} />
				                <button class="rounded-xl bg-lia-navy px-4 py-2 font-bold text-white">{job.status === 'running' ? 'Pausar' : 'Retomar'}</button>
				        </form>
				        <form method="POST" action="?/cancel" use:enhance onsubmit={confirmCancel}>
				                <button class="rounded-xl border border-red-300 px-4 py-2 font-bold text-red-700">Cancelar execução</button>
				        </form>
				</div>
			{:else}
				<form method="POST" action="?/start" use:enhance class="mt-5 flex flex-wrap items-end gap-4">
					<label class="text-sm font-bold">Quantidade de produtos
						<input required name="quantity" type="number" min="1" max="100000" value="200" class="mt-1 block w-36 rounded-xl border p-2" />
					</label>
					<label class="text-sm font-bold">Intervalo entre produtos
                                                <div class="mt-1 flex gap-2">
                                                        <input required name="interval" type="number" min="1" max="86400" value="1" class="block w-28 rounded-xl border p-2" />
                                                        <select name="intervalUnit" class="rounded-xl border p-2">
                                                                <option value="seconds">Segundos</option>
                                                                <option value="minutes" selected>Minutos</option>
                                                        </select>
                                                </div>
                                        </label>
					<button class="rounded-xl bg-lia-orange px-5 py-2 font-bold text-white">Iniciar</button>
				</form>
			{/if}
		{/if}
	</div>
</main>
