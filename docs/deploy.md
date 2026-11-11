# Deploy da integração Shopee

O build adiciona um handler agendado e a configuração local prevê um Cron Trigger por minuto para executar tarefas de atualização de preços iniciadas no painel. Nenhum agendamento publicado é alterado sem deploy autorizado.

O catálogo público usa D1; a importação e o relatório que consultavam a origem externa foram removidos. Produtos podem ser adicionados em `/admin/products/add`.

## Secrets do Worker

Obrigatórios: `ADMIN_USERNAME`, `ADMIN_PASSWORD` e `ADMIN_SESSION_SECRET` (senha e segredo com 32+ caracteres), `SHOPEE_APP_ID`, `SHOPEE_APP_SECRET`.
Opcionais: `GA4_PROPERTY_ID`, `GA4_SERVICE_ACCOUNT_EMAIL`, `GA4_SERVICE_ACCOUNT_PRIVATE_KEY`, `GA4_DASHBOARD_TOKEN` (relatórios GA4).

Cada comando pede o valor de forma interativa, sem exibi-lo:

```sh
npx wrangler secret put ADMIN_USERNAME
npx wrangler secret put ADMIN_PASSWORD
npx wrangler secret put ADMIN_SESSION_SECRET
npx wrangler secret put SHOPEE_APP_ID
npx wrangler secret put SHOPEE_APP_SECRET
```

Conferir a presença (só nomes, nunca valores): `node scripts/check-secrets.mjs`.

## Migrations

O Wrangler aplica as migrations em ordem numérica e registra as já aplicadas. Preserve as migrations históricas `0001` a `0010`; `0011_price_updates` cria o estado da rotina e `0012_price_update_results` acrescenta seus resultados. As migrations remotas exigem autorização explícita.

## Checklist (nesta ordem)

1. Validar localmente: `npm test`, `npx svelte-check --tsconfig ./tsconfig.json`, `npx vite build`.
2. Ver as migrations pendentes no remoto: `npx wrangler d1 migrations list achadinhos-candidates --remote`.
3. Backup opcional: `npx wrangler d1 export achadinhos-candidates --remote --output backup.sql`.
4. Aplicar: `npx wrangler d1 migrations apply achadinhos-candidates --remote`.
5. Configurar os secrets e conferir com `node scripts/check-secrets.mjs`.
6. **Antes** de publicar, deixar a regra de rate limiting do login ativa (abaixo).
7. Publicar: `npm run deploy` (build + `wrangler deploy`).
8. Conferir `/`, `/catalogo`, `/categoria/<slug>`, `/api/produtos` e `/sitemap-paginas.xml`.
9. Opcional: `/admin/shopee/test` para validar as credenciais Shopee (1 chamada real).

## Rate limiting de `POST /admin/login`

Configuração no painel Cloudflare (Security → WAF → Rate limiting rules):

- Expressão: `http.request.method eq "POST" and http.request.uri.path eq "/admin/login"`
- Característica: IP · Limite: 5 requisições por 10 minutos
- Ação: Block por 10 minutos (ou Managed Challenge)

Opcional: Cloudflare Access em `/admin/*`.
