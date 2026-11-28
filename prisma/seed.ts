/**
 * Seeds shared reference data (institutions). It does not create users: every user needs the
 * key ceremony, so the first one comes from `npx tsx scripts/bootstrap-user.ts`.
 */
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

const institutions = [
  ["trading212", "Trading 212", "GB"],
  ["ibkr", "Interactive Brokers", "US"],
  ["schwab", "Charles Schwab", "US"],
  ["fidelity_netbenefits", "Fidelity NetBenefits", "US"],
  ["hargreaves_lansdown", "Hargreaves Lansdown", "GB"],
  ["aviva_mymoney", "Aviva MyMoney", "GB"],
  ["legal_and_general", "Legal & General", "GB"],
  ["manual", "Manual", null]
] as const;

async function main() {
  for (const [slug, name, country] of institutions) {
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
