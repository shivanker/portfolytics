-- Existing BYOK users use Commercial userId/userSecret authentication.
CREATE TYPE "SnapTradeAuthMode" AS ENUM ('COMMERCIAL', 'PERSONAL');

ALTER TABLE "User" ADD COLUMN "snapTradeAuthMode" "SnapTradeAuthMode" NOT NULL DEFAULT 'COMMERCIAL';
