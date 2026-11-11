import assert from 'node:assert/strict';
import test from 'node:test';
import type { Product } from '../src/lib/types.ts';
import {
	classifyIdentifiedProduct,
	extractShopeeIdsFromUrl,
	nameSimilarity
} from '../src/lib/server/shopee/product-match.ts';

const product = (overrides: Partial<Product> = {}): Product =>
	({
		id: 'p1',
		name: 'Fone Bluetooth Sem Fio Pro',
		category: 'Eletrônicos',
		price: 50,
		image: '',
		url: 'https://s.shopee.com.br/abc',
		...overrides
	}) as Product;

const ids = { itemId: '100', shopId: '200' };
const node = (extra: Record<string, unknown> = {}) =>
	({
		itemId: '100',
		shopId: '200',
		productName: 'Fone Bluetooth Sem Fio Pro',
		priceMin: '50.00',
		priceMax: '50.00',
		...extra
	}) as never;

test('extrai IDs apenas de URLs completas, nunca de links curtos', () => {
	assert.deepEqual(extractShopeeIdsFromUrl('https://shopee.com.br/product/200/100'), {
		shopId: '200',
		itemId: '100'
	});
	assert.deepEqual(extractShopeeIdsFromUrl('https://shopee.com.br/opaanlp/200/100?utm_source=affiliate'), {
                shopId: '200',
                itemId: '100'
        });
        assert.deepEqual(extractShopeeIdsFromUrl('https://shopee.com.br/Fone-i.200.100'), {
		shopId: '200',
		itemId: '100'
	});
	assert.equal(extractShopeeIdsFromUrl('https://s.shopee.com.br/abc'), null);
	assert.equal(extractShopeeIdsFromUrl('https://example.com/product/200/100'), null);
	assert.equal(extractShopeeIdsFromUrl('nao-e-url'), null);
});

test('similaridade de nomes é apenas evidência', () => {
	assert.equal(nameSimilarity('Fone Bluetooth', 'fone bluetooth'), 1);
	assert.equal(nameSimilarity('Fone Bluetooth', 'Cadeira Gamer'), 0);
});

test('produto identificado: valido, preço alterado, indisponível e divergente', () => {
	assert.equal(classifyIdentifiedProduct(product(), ids, 'linked', [node()]).status, 'valid');

	const changed = classifyIdentifiedProduct(product(), ids, 'linked', [
		node({ priceMin: '45.00', priceMax: '45.00' })
	]);
	assert.equal(changed.status, 'price_changed');
	assert.equal(changed.apiPriceMin, 45);

	const missing = classifyIdentifiedProduct(product(), ids, 'linked', []);
	assert.equal(missing.status, 'needs_review');
	assert.equal(missing.detail.reasonCode, 'not_found');
	assert.equal(
		classifyIdentifiedProduct(product(), ids, 'linked', [node({ itemId: '101' })]).status,
		'uncertain'
	);
	assert.equal(
		classifyIdentifiedProduct(product(), ids, 'url_id', [
			node({ productName: 'Cadeira Gamer Preta' })
		]).status,
		'needs_review'
	);
	assert.equal(
		classifyIdentifiedProduct(product(), ids, 'linked', [node({ priceMin: null, priceMax: null })])
			.status,
		'needs_review'
	);
});
