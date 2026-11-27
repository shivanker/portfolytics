import bcrypt from "bcryptjs";
import { PrismaClient, UserRole } from "@prisma/client";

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

  const email = process.env.BOOTSTRAP_EMAIL;
  const password = process.env.BOOTSTRAP_PASSWORD;
  if (email && password) {
    await prisma.user.upsert({
      where: { email },
      update: {},
      create: {
        email,
        passwordHash: await bcrypt.hash(password, 12),
        role: UserRole.ADMIN,
        baseCurrency: process.env.BOOTSTRAP_BASE_CURRENCY ?? "GBP"
      }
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
