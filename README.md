# Achadinhos da Lia

Vitrine de ofertas e cupons da Shopee. Feita com SvelteKit + Tailwind. O catálogo ativo fica no D1.

## Rodando

```sh
npm install
npm run dev       # desenvolvimento
npm run build     # versão de produção
npm run check     # confere tipos e Svelte
npm run format    # arruma a formatação (Prettier)
```

As instruções de configuração local, acesso administrativo e teste da conexão Shopee estão em [docs/local-development.md](./docs/local-development.md).

## Como os produtos entram

Candidatos aprovados podem ser revalidados e adicionados diretamente ao catálogo D1 em `/admin/products/add`. A rotina em `/admin/products/audit` consulta e atualiza os preços no D1.

## Relatórios do Google Analytics 4

A configuração do GA4 e os eventos comerciais usam a propriedade `G-LE7LEHM879`. O endpoint privado de relatórios, as métricas disponíveis e a configuração necessária no Google Cloud, GA4 e Cloudflare estão descritos em [docs/ga4-reporting.md](./docs/ga4-reporting.md).

Cupons são resgatados manualmente na [página oficial de cupons da Shopee](https://shopee.com.br/m/cupom-de-desconto). Cada produto tem um atalho para essa página e orienta a pessoa a ativar o cupom antes de finalizar a compra.

## Categorias

`src/lib/categories.ts` padroniza nomes e aliases de categorias ("pets", "Pets", "eletronico"... viram a mesma categoria, com nome bonito e emoji). Categoria nova funciona sozinha; para escolher nome e emoji exatos, acrescente uma linha em `CATEGORY_DEFS`.

## Onde fica cada coisa

```
src/
  routes/
    +page.server.ts      carrega produtos do D1
    +page.svelte         só monta a página com os componentes
  lib/
    components/          SiteHeader, Hero (HeroFeed + LiaStage + OrbitCard),
                         FilterBar, ProductGrid, ProductCard,
                         SiteFooter, Toast
    filters.svelte.ts    estado e regras dos filtros/busca/ordenação
    spotlight.svelte.ts  animação dos destaques da hero
    products.ts          prepara os produtos para a vitrine
    categories.ts        cadastro de categorias
    format.ts            moeda, preço e texto sem acento
```

<!-- deploy -->
