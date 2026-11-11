import assert from 'node:assert/strict';
import { test } from 'node:test';
import { categoryChain } from '../src/lib/categories.ts';
import { classifyByRules, RULES } from '../src/lib/category-rules.ts';

test('todo alvo de regra existe com a cadeia inteira aprovada', () => {
        for (const rule of RULES) {
                const chain = categoryChain(rule.target);
                assert.ok(chain.length > 0, `${rule.id}: alvo inexistente`);
                assert.ok(
                        chain.every((node) => node.status === 'approved'),
                        `${rule.id}: alvo não aprovado`
                );
        }
        assert.equal(new Set(RULES.map((rule) => rule.id)).size, RULES.length);
});

test('pasta de amendoim é classificada em Alimentos > Mercearia > Pastas', () => {
        const result = classifyByRules(
                'Pasta de Amendoim Integral Vários Sabores Maniforce',
                { categoryHint: 'alimentos' }
        );

        assert.equal(result.status, 'matched');
        if (result.status !== 'matched') return;
        assert.equal(result.categoryId, 'alimentos-mercearia-pastas-de-untar');
        assert.equal(result.ruleId, 'alimentos-pasta-de-amendoim');
});

test('fichas de alfabetização são classificadas quando o título é claro', () => {
        const result = classifyByRules('Fichas de Alfabetização Infantil');

        assert.equal(result.status, 'matched');
        if (result.status !== 'matched') return;
        assert.equal(result.categoryId, 'papelaria-escolar');
});

test('título ambíguo não recebe classificação arbitrária', () => {
        const result = classifyByRules('Fone de ouvido com caixa de som bluetooth');

        assert.equal(result.status, 'ambiguous');
        if (result.status !== 'ambiguous') return;
        assert.ok(result.ruleIds.length > 1);
        assert.ok(result.categoryIds.length > 1);
});

test('produto sem regra clara permanece sem classificação', () => {
        const result = classifyByRules('Kit Coala Home Chá Branco', {
                categoryHint: 'alimentos'
        });

        assert.equal(result.status, 'none');
});

test('não há falsos positivos em títulos com palavras semelhantes', () => {
        const none = [
                ['Forma de sabonete em silicone', undefined],
                ['Saboneteira de parede', undefined],
                ['Extrator de suco de laranja', 'alimentos'],
                ['Cafeteira elétrica 110v', 'alimentos'],
                ['Pasta de dente sabor amendoim', undefined],
                ['Jogo de alfabetização brinquedo', undefined],
                ['Capa para notebook', undefined]
        ] as const;

        for (const [title, categoryHint] of none) {
                const result = classifyByRules(title, { categoryHint });
                assert.notEqual(result.status, 'matched', title);
        }
});

test('sabonete Chá Branco não é classificado como chá', () => {
        const result = classifyByRules('Sabonete líquido Chá Branco refil', {
                categoryHint: 'alimentos'
        });

        assert.equal(result.status, 'matched');
        if (result.status !== 'matched') return;
        assert.equal(result.categoryId, 'beleza-corpo');
});

test('regras com hint só valem dentro do departamento indicado', () => {
        assert.equal(classifyByRules('Chocolate ao leite 90g').status, 'none');

        const result = classifyByRules('Chocolate ao leite 90g', {
                categoryHint: 'alimentos'
        });

        assert.equal(result.status, 'matched');
        if (result.status !== 'matched') return;
        assert.equal(result.categoryId, 'alimentos-doces-snacks');
});

test('itens de categorias diferentes são classificados pelo título e pelo hint', () => {
        const cases = [
                {
                        title: 'Kit Potes Herméticos Marmita',
                        hint: 'alimentos',
                        expected: 'casa-cozinha-potes'
                },
                {
                        title: 'Filtro Coador de Café Reutilizável',
                        hint: 'alimentos',
                        expected: 'casa-cozinha-acessorios'
                },
                {
                        title: 'Kit Coala Sabonete Líquido Chá Branco',
                        hint: 'alimentos',
                        expected: 'beleza-corpo'
                }
        ];

        for (const item of cases) {
                const result = classifyByRules(item.title, {
                        categoryHint: item.hint
                });

                assert.equal(result.status, 'matched', item.title);
                if (result.status === 'matched') {
                        assert.equal(result.categoryId, item.expected, item.title);
                }
        }
});

test('regras de detalhamento exigem departamento e alvo dentro dele', () => {
        for (const rule of RULES.filter((item) => item.refines)) {
                assert.ok(rule.hint, `${rule.id}: regra de detalhamento sem hint`);
                assert.ok(
                        categoryChain(rule.target)[0]?.id === rule.hint,
                        `${rule.id}: alvo fora do hint`
                );
        }

        const result = classifyByRules('Coleira para Gatos', {
                categoryHint: 'pet-shop',
                refine: true
        });

        assert.equal(result.status, 'matched');
        if (result.status === 'matched') {
                assert.equal(result.categoryId, 'pet-shop-gatos');
        }
});