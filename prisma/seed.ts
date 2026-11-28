/**
 * Seeds shared reference data: the institution catalogue (`INSTITUTION_CATALOGUE`), the only
 * source of `Institution` rows (a migration inserts the same rows; this also refreshes names).
 * It does not create users: every user needs the key ceremony, so the first one comes from
 * `npx tsx scripts/bootstrap-user.ts`.
 */
import { PrismaClient } from "@prisma/client";
import { INSTITUTION_CATALOGUE } from "../src/lib/ledger/institutions";

const prisma = new PrismaClient();

async function main() {
  for (const [slug, name, country] of INSTITUTION_CATALOGUE) {
    await prisma.institution.upsert({
      where: { slug },
      update: { name, country },
      create: { slug, name, country }
    });
  }
}

main()
  .then(async () => {
    await prisma.$disconnect();
  })
  .catch(async (error) => {
    console.error(error);
    await prisma.$disconnect();
    process.exit(1);
  });
