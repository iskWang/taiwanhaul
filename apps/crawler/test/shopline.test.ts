import { describe, expect, test } from 'bun:test';
import { parseShoplineList, parseShoplineProduct } from '../src/shopline.ts';

const card = (id: string, content = '', variants: string[] = [], hasSelector = true): string => `<div class="product-item"><product-item product-id="${id}" ${hasSelector ? 'class="has-variant-selector"' : ''}><a href="/products/${id}" ga-product='${JSON.stringify({ title: 'Cake &amp; tea', variations: JSON.stringify(variants) })}'>${content}<div class="title">Visible title</div></a></product-item></div>`;
const page = (html: string) => parseShoplineList(html, 'https://shop.example.tw/products');

const productPage = (product: Record<string, unknown>): string => `app.value('product', JSON.parse('${JSON.stringify(JSON.stringify(product)).slice(1, -1)}'))`;

describe('parseShoplineList', () => {
  test('extracts title, variant, price, absolute URL and next pagination link', () => {
    const result = page(`${card('p1', '<div class="price-sale">NT$1,280</div><div class="price-crossed">NT$1,500</div>', ['large'])}<ul class="pagination"><li class="active"><a href="?page=1">1</a></li><li><a href="?page=2&amp;limit=24">2</a></li></ul>`);
    expect(result.items).toEqual([{ id: 'p1', name: 'Cake & tea', url: 'https://shop.example.tw/products/p1', amount: 1280, hasVariants: true }]);
    expect(result.nextPageUrl).toBe('https://shop.example.tw/products?page=2&limit=24');
    expect(page(card('p2', '', ['small'], false)).items[0].hasVariants).toBe(true);
    expect(page(card('p3', '', [], true)).items[0].hasVariants).toBe(false);
  });

  test('uses regular amount when no sale, treats zero and missing prices as null', () => {
    expect(page(card('p2', '<div class="price">NT$245</div>')).items[0].amount).toBe(245);
    expect(page(card('p3', '<div class="price-sale">NT$0</div><div class="price-crossed">NT$20</div>')).items[0].amount).toBeNull();
    expect(page(card('p4')).items[0].amount).toBeNull();
  });

  test('keeps first duplicate id and handles empty page', () => {
    expect(page(card('same', '<div class="price">NT$10</div>') + card('same', '<div class="price">NT$20</div>')).items[0].amount).toBe(10);
    expect(page('<html><body>nothing</body></html>')).toEqual({ items: [], nextPageUrl: null });
  });

});

describe('parseShoplineProduct', () => {
  const product = (overrides: Record<string, unknown> = {}): Record<string, unknown> => ({
    _id: 'p1',
    title_translations: { en: '  Cake  ', 'zh-hant': ' 鳳梨酥 ' },
    hide_price: false,
    is_preorder: true,
    sold_out: false,
    unlimited_quantity: false,
    out_of_stock_orderable: false,
    quantity: 5,
    variations: [],
    price: { cents: 200 },
    price_sale: { cents: 150 },
    ...overrides,
  });

  test('parses product-level data and picks sale price', () => {
    expect(parseShoplineProduct(productPage(product()), 'https://shop.example.tw/p')).toEqual({
      id: 'p1', name: '鳳梨酥', preorder: true,
      variants: [{ id: 'p1', label: '', amount: 150, inventory: 'in_stock' }],
    });
  });

  test('parses direct object literal app.value("product", {...}) format (e.g. sugar.com.tw)', () => {
    const html = `<script>app.value('product', ${JSON.stringify(product({
      _id: 'sugar-r710',
      title_translations: { 'zh-hant': '福祿滿堂 "R710" {禮盒}', en: 'Gift Set {R710}' },
      unlimited_quantity: true,
      quantity: 0,
      price_sale: { cents: 0 },
      price: { cents: 840 },
    }))} );</script>`;
    expect(parseShoplineProduct(html, 'https://www.sugar.com.tw/products/r710-gift-set')).toEqual({
      id: 'sugar-r710',
      name: '福祿滿堂 "R710" {禮盒}',
      preorder: true,
      variants: [{ id: 'sugar-r710', label: '', amount: 840, inventory: 'in_stock' }],
    });

    // Reject truncated call (missing closing ')'), trailing JS expressions, and malformed literal JSON.
    const validObj = JSON.stringify(product({ _id: 'p-trunc', quantity: 0 }));
    expect(parseShoplineProduct(`app.value('product', ${validObj}`, '')).toBeNull();
    expect(parseShoplineProduct(`app.value('product', ${validObj} + extra)`, '')).toBeNull();
    expect(parseShoplineProduct(`app.value('product', {broken: true})`, '')).toBeNull();
    expect(parseShoplineProduct(`app.value('product', {"_id":"p1","title_translations":{"en":"A"}`, '')).toBeNull();
  });

  test('enforces inventory flag precedence (sold_out > unlimited/orderable > numeric quantity > unknown)', () => {
    const soldOutBeatsUnlimited = product({ sold_out: true, unlimited_quantity: true, out_of_stock_orderable: true, quantity: 99 });
    expect(parseShoplineProduct(productPage(soldOutBeatsUnlimited), '')?.variants[0].inventory).toBe('sold_out');

    const orderableBeatsZero = product({ sold_out: false, unlimited_quantity: false, out_of_stock_orderable: true, quantity: 0 });
    expect(parseShoplineProduct(productPage(orderableBeatsZero), '')?.variants[0].inventory).toBe('in_stock');

    const unlimitedBeatsMissing = product({ sold_out: false, unlimited_quantity: true, out_of_stock_orderable: false, quantity: undefined });
    expect(parseShoplineProduct(productPage(unlimitedBeatsMissing), '')?.variants[0].inventory).toBe('in_stock');
  });

  test('parses per-variant labels, prices and stock state', () => {
    const data = product({
      variations: [
        { key: 'v1', fields_translations: { 'zh-hant': ['大盒', '12 入'] }, quantity: 0, price_sale: { cents: 0 }, price: { cents: 240 } },
        { key: 'v2', fields_translations: { en: ['Small'] }, quantity: 2, price_sale: { cents: 100 }, price: { cents: 240 } },
      ],
      unlimited_quantity: false,
      out_of_stock_orderable: false,
    });
    expect(parseShoplineProduct(productPage(data), '')?.variants).toEqual([
      { id: 'v1', label: '大盒 / 12 入', amount: 240, inventory: 'sold_out' },
      { id: 'v2', label: '', amount: 100, inventory: 'in_stock' },
    ]);
  });

  test('hides prices, respects product sold-out flags and falls back to translated title', () => {
    const data = product({
      title_translations: { en: ' Cake ' },
      hide_price: true,
      sold_out: true,
      variations: [{ key: 'v1', fields_translations: {}, quantity: 4, price: { cents: 200 } }],
    });
    expect(parseShoplineProduct(productPage(data), '')).toEqual({
      id: 'p1', name: 'Cake', preorder: true,
      variants: [{ id: 'v1', label: '', amount: null, inventory: 'sold_out' }],
    });
  });

  test('returns null for missing or broken product data and decodes JS escapes', () => {
    expect(parseShoplineProduct('<html></html>', '')).toBeNull();
    expect(parseShoplineProduct("app.value('product', JSON.parse('{broken'))", '')).toBeNull();
    const encoded = `app.value('product', JSON.parse('{"_id":"p\\x271","title_translations":{"zh-hant":"A\\u0026B"},"variations":[]}'))`;
    expect(parseShoplineProduct(encoded, '')?.name).toBe('A&B');
  });

  test('returns null for unreadable variants and labels without throwing', () => {
    expect(parseShoplineProduct(productPage(product({ variations: [null] })), '')).toBeNull();
    expect(parseShoplineProduct(productPage(product({
      variations: [{ key: 'v1', fields_translations: { 'zh-hant': 'not an array' } }],
    })), '')).toBeNull();
    expect(parseShoplineProduct(null as unknown as string, '')).toBeNull();
  });

  test('accepts identity and braced Unicode escapes in the JS string', () => {
    const html = String.raw`app.value('product', JSON.parse('{"_id":"p1","title_translations":{"zh-hant":"\a\u{41}"},"variations":[]}'))`;
    expect(parseShoplineProduct(html, '')?.name).toBe('aA');
  });


  test('accepts JavaScript line continuations in product strings', () => {
    const prefix = "app.value('product', JSON.parse('{\"_id\":\"p1\",\"title_translations\":{\"zh-hant\":\"A";
    const suffix = "B\"},\"variations\":[]}'))";
    for (const ending of ['\n', '\r\n', '\u2028', '\u2029']) {
      expect(parseShoplineProduct(prefix + '\\' + ending + suffix, '')?.name).toBe('AB');
    }
  });
  test('returns null for non-integer and unsafe prices', () => {
    const decimal = product({ price_sale: { cents: 1.5 }, price: { cents: 200 } });
    const unsafe = product({ price_sale: { cents: 0 }, price: { cents: Number.MAX_SAFE_INTEGER + 1 } });
    expect(parseShoplineProduct(productPage(decimal), '')?.variants[0].amount).toBeNull();
    expect(parseShoplineProduct(productPage(unsafe), '')?.variants[0].amount).toBeNull();
  });

  test('distinguishes unknown/unparseable inventory from confirmed sold-out', () => {
    for (const quantity of ['0', null, undefined, 'in-stock']) {
      const data = product({ quantity, unlimited_quantity: false, out_of_stock_orderable: false, sold_out: false });
      expect(parseShoplineProduct(productPage(data), '')?.variants[0].inventory).toBe('unknown');
    }
    const zeroStock = product({ quantity: 0, unlimited_quantity: false, out_of_stock_orderable: false, sold_out: false });
    expect(parseShoplineProduct(productPage(zeroStock), '')?.variants[0].inventory).toBe('sold_out');

    const stringPrices = product({
      price_sale: { cents: '150' },
      price: { cents: 200 },
    });
    const zeroSale = product({ price_sale: { cents: '0' }, price: { cents: 200 } });
    const stringRegular = product({ price_sale: { cents: 0 }, price: { cents: '200' } });
    expect(parseShoplineProduct(productPage(stringPrices), '')?.variants[0].amount).toBeNull();
    expect(parseShoplineProduct(productPage(zeroSale), '')?.variants[0].amount).toBe(200);
    expect(parseShoplineProduct(productPage(stringRegular), '')?.variants[0].amount).toBeNull();
  });

  test('fails closed when variations field is missing or not an array', () => {
    const missingVariations = product();
    delete missingVariations.variations;
    expect(parseShoplineProduct(productPage(missingVariations), '')).toBeNull();
    expect(parseShoplineProduct(productPage(product({ variations: null })), '')).toBeNull();
    expect(parseShoplineProduct(productPage(product({ variations: {} })), '')).toBeNull();
  });
});

