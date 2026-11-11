import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('órbita pausa as duas rotações na interação sem alterar sua duração', () => {
	const stage = readFileSync(new URL('../src/lib/components/LiaStage.svelte', import.meta.url), 'utf8');
	assert.match(stage, /animation:\s*spin 18s linear infinite/);
	assert.match(stage, /animation:\s*unspin 18s linear infinite/);
	assert.match(stage, /\.orbit:has\(\.upright:hover\)\s*\.upright\s*\{\s*animation-play-state:\s*paused/);
	assert.match(stage, /\.orbit:has\(:global\(\.pop:focus-visible\)\)\s*\.upright\s*\{\s*animation-play-state:\s*paused/);
	assert.doesNotMatch(stage, /:has\([^{]+\)[^{]*\{[^}]*animation-duration/s);
});

test('troca dos produtos não ocorre durante a interação', () => {
	const spotlight = readFileSync(new URL('../src/lib/spotlight.svelte.ts', import.meta.url), 'utf8');
	assert.match(spotlight, /shown\.length < 2 \|\| orbitPaused\?\.\(\)/);
});

test('produto que retorna antes da troca não permanece invisível', () => {
	const product = readFileSync(new URL('../src/lib/components/OrbitProduct.svelte', import.meta.url), 'utf8');
	assert.match(product, /incoming\?\.id === displayedProduct\?\.id\) \{\s*leaving = false/);
});
