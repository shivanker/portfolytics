/**
 * Writes a synthetic transactions CSV (the generic format) to stdout, for checking a deployment
 * at the upload limits without real data (docs/DEPLOYMENT.md "First-deployment checks"):
 *
 *   npx tsx scripts/synthetic-statement.ts --rows 20000 > synthetic-20000.csv
 *
 * Rows are cash only (deposits and withdrawals of invented amounts on consecutive days from
 * 2015-01-01), so importing the file asks no market-data provider about any instrument. Every
 * row has its own reference, so the file imports as that many new rows. At 20,000 rows the file
 * is about 1 MB (well under the upload limits once gzipped) and the user's export is well over
 * the platform's 4.5 MB limit on a buffered response.
 */
const USAGE = "Usage: synthetic-statement.ts --rows <1..20000> [--prefix SYN]";

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index === -1 ? undefined : process.argv[index + 1];
}

const rows = Number(arg("rows"));
const prefix = arg("prefix") ?? "SYN";
if (!Number.isInteger(rows) || rows < 1 || rows > 20_000 || !/^[A-Z0-9-]{1,16}$/.test(prefix)) {
  console.error(USAGE);
  process.exit(2);
}

const start = Date.UTC(2015, 0, 1);
const lines = ["Date,Action,Amount,Currency,Reference"];
for (let i = 0; i < rows; i += 1) {
  const date = new Date(start + Math.floor(i / 4) * 86_400_000).toISOString().slice(0, 10);
  const withdrawal = i % 5 === 4;
  const amount = `${withdrawal ? 10 + (i % 7) : 100 + (i % 97)}.${String(i % 100).padStart(2, "0")}`;
  lines.push(`${date},${withdrawal ? "Withdrawal" : "Deposit"},${amount},GBP,${prefix}-${i}`);
}
process.stdout.write(`${lines.join("\n")}\n`);
