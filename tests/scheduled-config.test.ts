import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { patchWorkerSource } from '../scripts/add-scheduled-handler.mjs';

test('configuração agenda a rotina persistente de preços', () => {
	const config = JSON.parse(readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')) as {
		triggers: { crons: string[] };
	};
	assert.deepEqual(config.triggers.crons, ['* * * * *']);
	const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
		scripts: { build: string; preview: string };
	};
	assert.match(manifest.scripts.build, /add-scheduled-handler/);
	assert.match(manifest.scripts.preview, /wrangler dev --test-scheduled/);
});

test('patch do Worker anexa scheduled sem perder fetch e é idempotente', () => {
	const source = "import x from 'y';\nexport default {\n\tasync fetch() {}\n};\n";
	const patched = patchWorkerSource(source);
	assert.match(patched, /const __app = \{/);
	assert.match(patched, /scheduled\(_controller, env, ctx\)/);
	assert.match(patched, /fetch: __app\.fetch/);
	assert.equal(patchWorkerSource(patched), patched);
	assert.throws(() => patchWorkerSource('export const a = 1;'));
});
