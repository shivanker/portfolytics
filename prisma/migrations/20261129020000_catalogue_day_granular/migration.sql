-- No shared catalogue row carries a time finer than a day that an import can set (review
-- finding 2), and institutions come only from the seeded catalogue.
ALTER TABLE "Instrument" DROP COLUMN "updatedAt";
ALTER TABLE "InstrumentMarketLink" DROP COLUMN "updatedAt";
ALTER TABLE "InstrumentMarketLink" ALTER COLUMN "checkedAt" SET DATA TYPE DATE USING ("checkedAt" AT TIME ZONE 'UTC')::date;
ALTER TABLE "Institution" ALTER COLUMN "createdAt" SET DATA TYPE DATE USING ("createdAt" AT TIME ZONE 'UTC')::date;
ALTER TABLE "Institution" ALTER COLUMN "createdAt" SET DEFAULT CURRENT_DATE;

-- The catalogue (src/lib/ledger/institutions.ts INSTITUTION_CATALOGUE; prisma/seed.ts refreshes
-- names). Ids are deterministic so every database has the same rows.
INSERT INTO "Institution" ("id", "slug", "name", "country") VALUES
  ('inst_trading212', 'trading212', 'Trading 212', 'GB'),
  ('inst_ibkr', 'ibkr', 'Interactive Brokers', 'US'),
  ('inst_schwab', 'schwab', 'Charles Schwab', 'US'),
  ('inst_fidelity_netbenefits', 'fidelity_netbenefits', 'Fidelity NetBenefits', 'US'),
  ('inst_hargreaves_lansdown', 'hargreaves_lansdown', 'Hargreaves Lansdown', 'GB'),
  ('inst_aviva_mymoney', 'aviva_mymoney', 'Aviva MyMoney', 'GB'),
  ('inst_legal_and_general', 'legal_and_general', 'Legal & General', 'GB'),
  ('inst_manual', 'manual', 'Manual', NULL)
ON CONFLICT ("slug") DO NOTHING;

-- Rows an import created from a slug the user supplied, and aliases scoped to such a broker.
-- An account keeps its slug sealed in its payload and shows it made readable, which is what
-- these rows' names were.
DELETE FROM "Institution" WHERE "slug" NOT IN ('trading212', 'ibkr', 'schwab', 'fidelity_netbenefits', 'hargreaves_lansdown', 'aviva_mymoney', 'legal_and_general', 'manual');
DELETE FROM "InstrumentAlias" WHERE "source" <> 'canonical' AND "source" NOT IN ('trading212', 'ibkr', 'schwab', 'fidelity_netbenefits', 'hargreaves_lansdown', 'aviva_mymoney', 'legal_and_general', 'manual');

-- The retry time of an unresolved link is set in one user's request too: a day, rounded up.
ALTER TABLE "InstrumentMarketLink" ALTER COLUMN "nextAttemptAt" SET DATA TYPE DATE
  USING ((("nextAttemptAt" AT TIME ZONE 'UTC') + interval '1 day' - interval '1 microsecond')::date);
