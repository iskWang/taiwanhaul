-- Brand direct-shop Merchants (nullable platform_id) and Offer visibility (hidden flag).
-- Rebuild merchants and offers together so foreign keys stay valid inside a single transaction.
CREATE TABLE merchants_new (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  platform_id       TEXT REFERENCES platforms(id),
  platform_operated INTEGER NOT NULL DEFAULT 0 CHECK (platform_operated IN (0, 1))
);

INSERT INTO merchants_new (id, name, platform_id, platform_operated)
SELECT id, name, platform_id, platform_operated FROM merchants;

CREATE TABLE offers_new (
  id            TEXT PRIMARY KEY,
  variant_id    TEXT NOT NULL REFERENCES variants(id),
  merchant_id   TEXT NOT NULL REFERENCES merchants_new(id),
  outbound_link TEXT NOT NULL,
  amount        INTEGER CHECK (amount IS NULL OR amount >= 0), -- TWD
  checked_on    TEXT CHECK (checked_on IS NULL OR checked_on GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]'), -- Asia/Taipei date
  hidden        INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1))
);

INSERT INTO offers_new (id, variant_id, merchant_id, outbound_link, amount, checked_on)
SELECT id, variant_id, merchant_id, outbound_link, amount, checked_on FROM offers;

DROP TABLE offers;
DROP TABLE merchants;

ALTER TABLE merchants_new RENAME TO merchants;
ALTER TABLE offers_new RENAME TO offers;

CREATE INDEX offers_variant ON offers(variant_id);
