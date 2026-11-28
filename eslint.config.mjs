import nextVitals from "eslint-config-next/core-web-vitals";

/**
 * Private models that only `src/lib/vault/` may query (docs/PRIVACY_MODEL.md "Rules for code"
 * 1). Must equal `convertedPrivateModels()` in `src/lib/vault/manifest.ts`; the manifest test
 * checks that. Add a model here when its repository lands.
 */
const VAULT_ONLY_MODELS = ["Account", "BrokerSnapshotSet", "ImportBatch", "ImportRow", "RawPayload", "ReconciliationRun", "Transaction", "UserInstrumentClassification", "ValuationSnapshot"];

const lowerFirst = (name) => name.charAt(0).toLowerCase() + name.slice(1);

/**
 * Refused for the models above: a Prisma delegate method call on them (`<anything>.account.
 * findMany(...)`, `tx.transaction.create(...)`), the delegate itself on a client named
 * `prisma`, `db`, `client`, or `<anything>.prisma`, and raw SQL that names the table in double
 * quotes. A tripwire, not a proof: the manifest and at-rest tests are the guarantee.
 */
function vaultOnlyRestrictions(models) {
  if (models.length === 0) return [];
  const delegates = models.map(lowerFirst).join("|");
  const tables = models.join("|");
  const message = "Read and write this private model only through its repository in src/lib/vault/repos/ (docs/PRIVACY_MODEL.md, Rules for code 1).";
  const methods = "findMany|findFirst|findFirstOrThrow|findUnique|findUniqueOrThrow|create|createMany|createManyAndReturn|update|updateMany|updateManyAndReturn|upsert|delete|deleteMany|count|aggregate|groupBy";
  return [
    { selector: `CallExpression > MemberExpression.callee[property.name=/^(${methods})$/] > MemberExpression.object[property.name=/^(${delegates})$/]`, message },
    { selector: `MemberExpression[property.name=/^(${delegates})$/][object.type="Identifier"][object.name=/^(prisma|db|client|trx)$/]`, message },
    { selector: `MemberExpression[property.name=/^(${delegates})$/][object.type="MemberExpression"][object.property.name="prisma"]`, message },
    { selector: `TemplateElement[value.raw=/"(${tables})"/]`, message },
    { selector: `Literal[value=/"(${tables})"/]`, message }
  ];
}

const config = [
  ...nextVitals,
  {
    ignores: [".next/**", "node_modules/**", "coverage/**", "prisma/migrations/**"]
  },
  {
    // Logging in src/ goes through src/lib/log.ts (docs/PRIVACY_MODEL.md, "Rules for code").
    // A warning until WP5b migrates the remaining console calls, then an error.
    files: ["src/**/*.{js,jsx,mjs,cjs,ts,tsx,mts,cts}"],
    ignores: ["src/lib/log.ts"],
    rules: {
      "no-console": "warn"
    }
  },
  ...(VAULT_ONLY_MODELS.length
    ? [
        {
          files: ["src/**/*.{ts,tsx,mts,cts}", "scripts/**/*.{ts,mts,cts}", "prisma/**/*.ts"],
          ignores: ["src/lib/vault/**", "src/**/__tests__/**", "src/**/*.test.{ts,tsx}"],
          rules: {
            "no-restricted-syntax": ["error", ...vaultOnlyRestrictions(VAULT_ONLY_MODELS)]
          }
        }
      ]
    : [])
];

export default config;
