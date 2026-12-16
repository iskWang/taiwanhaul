-- Curated brand direct-shop cutover (ADR 0005 / #57).
-- Hides legacy Platform-backed Offers and inserts initial allowlisted official brand-shop
-- Products, Variants, Offers, and multilingual Aliases for 維格餅家 and 糖村.

UPDATE offers
SET hidden = 1
WHERE merchant_id IN (SELECT id FROM merchants WHERE platform_id IS NOT NULL);

INSERT OR IGNORE INTO merchants (id, name, platform_id, platform_operated) VALUES
  ('vigorkobo-official', '維格餅家 官網', NULL, 0),
  ('sugar-official',     '糖村 官網',     NULL, 0);

INSERT OR IGNORE INTO products (id, brand, name, model, category) VALUES
  ('vigorkobo-tea-pineapple-cake',   '維格餅家', '鳳梨茶酥禮盒',            '',     'food'),
  ('vigorkobo-apple-pineapple-cake', '維格餅家', '金磚獻禮 蘋果鳳梨酥 10入', '',     'food'),
  ('sugar-r710-gift-set',            '糖村',     '福祿滿堂禮盒 R710',       'R710', 'food'),
  ('sugar-u705-gift-set',            '糖村',     '金玉滿溢禮盒 U705',       'U705', 'food');

INSERT OR IGNORE INTO variants (id, product_id, name) VALUES
  ('vigorkobo-tea-pineapple-cake-box',  'vigorkobo-tea-pineapple-cake',   '單盒'),
  ('vigorkobo-tea-pineapple-cake-case', 'vigorkobo-tea-pineapple-cake',   '一箱♥12盒'),
  ('vigorkobo-apple-pineapple-cake-10', 'vigorkobo-apple-pineapple-cake', '10入'),
  ('sugar-r710-gift-set-box',           'sugar-r710-gift-set',            '禮盒'),
  ('sugar-u705-gift-set-box',           'sugar-u705-gift-set',            '禮盒');

INSERT OR IGNORE INTO offers (id, variant_id, merchant_id, outbound_link, amount, checked_on, hidden) VALUES
  (
    'vigorkobo-tea-pineapple-cake-box-official',
    'vigorkobo-tea-pineapple-cake-box',
    'vigorkobo-official',
    'https://www.vigorkobo.com/products/tea-taste-pineapple-cake-gift-box-1',
    880,
    '2026-12-16',
    0
  ),
  (
    'vigorkobo-tea-pineapple-cake-case-official',
    'vigorkobo-tea-pineapple-cake-case',
    'vigorkobo-official',
    'https://www.vigorkobo.com/products/tea-taste-pineapple-cake-gift-box-1',
    10560,
    '2026-12-16',
    0
  ),
  (
    'vigorkobo-apple-pineapple-cake-10-official',
    'vigorkobo-apple-pineapple-cake-10',
    'vigorkobo-official',
    'https://www.vigorkobo.com/products/gold-bar-apple-and-pineapple-cake-1',
    688,
    '2026-12-16',
    0
  ),
  (
    'sugar-r710-gift-set-box-official',
    'sugar-r710-gift-set-box',
    'sugar-official',
    'https://www.sugar.com.tw/products/r710-gift-set',
    840,
    '2026-12-16',
    0
  ),
  (
    'sugar-u705-gift-set-box-official',
    'sugar-u705-gift-set-box',
    'sugar-official',
    'https://www.sugar.com.tw/products/u705-gift-set',
    1347,
    '2026-12-16',
    0
  );

INSERT OR IGNORE INTO aliases (product_id, locale, alias) VALUES
  -- 維格餅家 鳳梨茶酥禮盒
  ('vigorkobo-tea-pineapple-cake', 'zh-TW', '鳳梨酥'),
  ('vigorkobo-tea-pineapple-cake', 'zh-TW', '維格餅家'),
  ('vigorkobo-tea-pineapple-cake', 'zh-TW', '維格鳳梨酥'),
  ('vigorkobo-tea-pineapple-cake', 'zh-CN', '凤梨酥'),
  ('vigorkobo-tea-pineapple-cake', 'zh-CN', '维格饼家'),
  ('vigorkobo-tea-pineapple-cake', 'en',    'pineapple cake'),
  ('vigorkobo-tea-pineapple-cake', 'en',    'vigor kobo'),
  ('vigorkobo-tea-pineapple-cake', 'th',    'พายสับปะรด'),
  ('vigorkobo-tea-pineapple-cake', 'vi',    'bánh dứa'),
  ('vigorkobo-tea-pineapple-cake', 'ms',    'tat nanas'),
  ('vigorkobo-tea-pineapple-cake', 'fil',   'pineapple cake'),

  -- 維格餅家 金磚獻禮 蘋果鳳梨酥 10入
  ('vigorkobo-apple-pineapple-cake', 'zh-TW', '鳳梨酥'),
  ('vigorkobo-apple-pineapple-cake', 'zh-TW', '蘋果鳳梨酥'),
  ('vigorkobo-apple-pineapple-cake', 'zh-TW', '維格餅家'),
  ('vigorkobo-apple-pineapple-cake', 'zh-CN', '凤梨酥'),
  ('vigorkobo-apple-pineapple-cake', 'zh-CN', '维格饼家'),
  ('vigorkobo-apple-pineapple-cake', 'en',    'pineapple cake'),
  ('vigorkobo-apple-pineapple-cake', 'en',    'apple pineapple cake'),
  ('vigorkobo-apple-pineapple-cake', 'en',    'vigor kobo'),
  ('vigorkobo-apple-pineapple-cake', 'th',    'พายสับปะรด'),
  ('vigorkobo-apple-pineapple-cake', 'vi',    'bánh dứa'),
  ('vigorkobo-apple-pineapple-cake', 'ms',    'tat nanas'),
  ('vigorkobo-apple-pineapple-cake', 'fil',   'pineapple cake'),

  -- 糖村 福祿滿堂禮盒 R710
  ('sugar-r710-gift-set', 'zh-TW', '牛軋糖'),
  ('sugar-r710-gift-set', 'zh-TW', '牛軋餅'),
  ('sugar-r710-gift-set', 'zh-TW', '糖村'),
  ('sugar-r710-gift-set', 'zh-CN', '牛轧糖'),
  ('sugar-r710-gift-set', 'zh-CN', '糖村'),
  ('sugar-r710-gift-set', 'en',    'nougat'),
  ('sugar-r710-gift-set', 'en',    'nougat crackers'),
  ('sugar-r710-gift-set', 'en',    'sugar & spice'),
  ('sugar-r710-gift-set', 'th',    'ตังเม'),
  ('sugar-r710-gift-set', 'vi',    'kẹo nougat'),
  ('sugar-r710-gift-set', 'ms',    'gula-gula nougat'),
  ('sugar-r710-gift-set', 'fil',   'nougat'),

  -- 糖村 金玉滿溢禮盒 U705
  ('sugar-u705-gift-set', 'zh-TW', '牛軋糖'),
  ('sugar-u705-gift-set', 'zh-TW', '糖村'),
  ('sugar-u705-gift-set', 'zh-TW', '伴手禮禮盒'),
  ('sugar-u705-gift-set', 'zh-CN', '牛轧糖'),
  ('sugar-u705-gift-set', 'zh-CN', '糖村'),
  ('sugar-u705-gift-set', 'en',    'nougat'),
  ('sugar-u705-gift-set', 'en',    'sugar & spice'),
  ('sugar-u705-gift-set', 'en',    'taiwan gift box'),
  ('sugar-u705-gift-set', 'th',    'ตังเม'),
  ('sugar-u705-gift-set', 'vi',    'kẹo nougat'),
  ('sugar-u705-gift-set', 'ms',    'gula-gula nougat'),
  ('sugar-u705-gift-set', 'fil',   'nougat');
