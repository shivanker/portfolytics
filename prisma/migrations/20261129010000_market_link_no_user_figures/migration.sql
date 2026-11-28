-- A shared market link stores only what is not derived from one user's trades (review finding
-- 1): whether the cross-check passed, not its figures, and candidate details without ledger
-- dates, trade currencies, counts, or ratios.
ALTER TABLE "InstrumentMarketLink" ADD COLUMN "priceCheckPassed" BOOLEAN;

UPDATE "InstrumentMarketLink"
SET "priceCheckPassed" = ("priceCheck"->>'passed')::boolean
WHERE "priceCheck" IS NOT NULL AND jsonb_typeof("priceCheck"->'passed') = 'boolean';

ALTER TABLE "InstrumentMarketLink" DROP COLUMN "priceCheck";

UPDATE "InstrumentMarketLink" AS l
SET candidates = coalesce((
  SELECT jsonb_agg(
    CASE c->>'outcome'
      WHEN 'passed' THEN jsonb_set(c, '{detail}', '"price check passed"')
      WHEN 'unverified' THEN jsonb_set(c, '{detail}', '"no priced trades to check against"')
      WHEN 'price_check_failed' THEN jsonb_set(c, '{detail}', '"price check failed"')
      WHEN 'no_currency' THEN jsonb_set(c, '{detail}', '"provider gave no quote currency"')
      WHEN 'no_bars_in_range' THEN jsonb_set(c, '{detail}', to_jsonb(regexp_replace(coalesce(c->>'detail', ''), ';\s*ledger activity.*$', '')))
      ELSE c
    END
    ORDER BY t.ord)
  FROM jsonb_array_elements(l.candidates) WITH ORDINALITY AS t(c, ord)
), '[]'::jsonb)
WHERE jsonb_typeof(l.candidates) = 'array';
