import { categoryChain, resolveCategory } from './categories';
import { classifyByRules } from './category-rules';
import { normalizeText } from './format';
import type { Product, ShowcaseProduct } from './types';

/**
 * Desconto em %, só entre valores comparáveis: preço atual e original ambos únicos ou ambos
 * intervalos (compara mínimo com mínimo). Caso contrário, ou sem preço original, não há desconto.
 */
export function discountPercent(product: Product): number | null {
	const { price, priceMax, previousPrice, previousPriceMax } = product;
	if (previousPrice === undefined || !(previousPrice > price)) return null;
	if ((priceMax === undefined) !== (previousPriceMax === undefined)) return null;
	const percent = Math.round((1 - price / previousPrice) * 100);
	return percent > 0 ? percent : null;
}

/** Desconto mínimo (em %) que define um Achadinho; o restante da base é só Catálogo. */
export const ACHADINHO_MIN_DISCOUNT = 20;

/** Achadinho = desconto de 20% ou mais, medido pelo mesmo cálculo exibido nos cards. */
export function isAchadinho(product: Product): boolean {
	return (discountPercent(product) ?? 0) >= ACHADINHO_MIN_DISCOUNT;
}

/**
 * Classifica cada produto na taxonomia e pré-calcula desconto e texto de busca (feito uma vez,
 * não a cada filtro). Produtos sem categoria aprovada não entram na vitrine.
 */
export function toShowcase(products: Product[]): ShowcaseProduct[] {
        return products.flatMap((product) => {
                let path = product.categoryId
                        ? categoryChain(product.categoryId)
                        : (() => {
                                        const resolution = resolveCategory(product.category);
                                        return resolution.status === 'ok' ? resolution.path : [];
                                })();

                if (path.length === 0 || !path.every((node) => node.status === 'approved')) return [];

                if (!product.categoryId) {
                        const baseCategory = path[path.length - 1];
                        const refined = classifyByRules(product.name, {
                                categoryHint: path[0].id,
                                categoryId: baseCategory.id,
                                refine: true
                        });

                        if (refined.status === 'matched') {
                                const refinedPath = categoryChain(refined.categoryId);
                                const preservesOriginalPath =
                                        refinedPath.length > path.length &&
                                        path.every((node, index) => refinedPath[index]?.id === node.id) &&
                                        refinedPath.every((node) => node.status === 'approved');

                                if (preservesOriginalPath) path = refinedPath;
                        }
                }

                const category = path[path.length - 1];
                const names = path.map((node) => node.name).join(' ');

                return {
                        ...product,
                        categoryId: category.id,
                        categoryKey: category.id,
                        categoryLabel: category.name,
                        categoryPath: path.map((node) => node.id),
                        searchText: normalizeText(`${product.name} ${names}`),
                        discountPercent: discountPercent(product)
                };
        });
}

/** Do mais novo para o mais antigo (datas em formato ISO ordenam como texto). */
export function byNewest(a: Product, b: Product): number {
	const first = a.publishedAt ?? '';
	const second = b.publishedAt ?? '';
	return first < second ? 1 : first > second ? -1 : 0;
}

/** Os melhores achados: mais novos primeiro, desempate pelo maior desconto. */
export function pickHighlights(items: ShowcaseProduct[], count = 30): ShowcaseProduct[] {
	return [...items]
		.sort((a, b) => byNewest(a, b) || (b.discountPercent ?? 0) - (a.discountPercent ?? 0))
		.slice(0, count);
}
