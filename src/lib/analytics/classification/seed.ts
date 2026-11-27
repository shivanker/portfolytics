/**
 * Curated classification seed (TECH_PLAN 6.2, source "seed"). A fund is classified as a whole
 * in v1 (look-through is v2). Entries are keyed by any of:
 *
 *   isin:<ISIN>            figi:<FIGI>
 *   symbol:<SYMBOL>        the ledger symbol on any venue (London listings carry ".L")
 *   symbol:<SYMBOL>@<MIC>  the ledger symbol on one exchange code
 *
 * A bare US ticker also names a `currency`, so it never matches a foreign listing that shares
 * the ticker. Grow this list as new instruments need a curated classification.
 */
import type { ClassificationField } from "@/lib/analytics/types";

export type SeedEntry = {
  keys: string[];
  /** Trading currency the instrument must have for a symbol key to match (GBX counts as GBP). */
  currency?: string;
  classification: Partial<Record<ClassificationField, string>>;
  note?: string;
};

const etf = (region: string, sector: string, country?: string): SeedEntry["classification"] => ({
  assetClass: "EQUITY",
  vehicle: "ETF",
  sector,
  region,
  ...(country ? { country } : {})
});

const stock = (sector: string, region = "US", country = "US"): SeedEntry["classification"] => ({
  assetClass: "EQUITY",
  vehicle: "STOCK",
  sector,
  region,
  country
});

const gold: SeedEntry["classification"] = { assetClass: "COMMODITY", vehicle: "ETC", sector: "PRECIOUS_METALS", region: "GLOBAL" };
const commodityFund: SeedEntry["classification"] = { assetClass: "COMMODITY", vehicle: "ETF", sector: "COMMODITIES", region: "GLOBAL" };

export const CLASSIFICATION_SEED: SeedEntry[] = [
  // S&P 500 trackers (GBP/USD lines in London)
  { keys: ["symbol:VUSA.L", "symbol:VUAG.L", "symbol:CSPX.L", "symbol:CSP1.L", "symbol:IUSA.L", "symbol:SPXP.L", "symbol:SPX5.L", "symbol:VUSD.L", "isin:IE00B3XXRP09", "isin:IE00BFMXXD54", "isin:IE00B5BMR087"], classification: etf("US", "DIVERSIFIED", "US"), note: "S&P 500" },
  // S&P 500 Information Technology sector
  { keys: ["symbol:IITU.L", "symbol:IUIT.L", "isin:IE00B3WJKG14"], classification: etf("US", "INFORMATION_TECHNOLOGY", "US"), note: "S&P 500 Information Technology" },
  // Nasdaq 100
  { keys: ["symbol:EQQQ.L", "symbol:CNX1.L", "symbol:CNDX.L", "symbol:EQGB.L", "isin:IE0032077012", "isin:IE00B53SZB19"], classification: etf("US", "INFORMATION_TECHNOLOGY", "US"), note: "Nasdaq 100" },
  // FTSE 100
  { keys: ["symbol:ISF.L", "symbol:VUKE.L", "symbol:VUKG.L", "symbol:CUKX.L", "isin:IE0005042456", "isin:IE00B810Q511", "isin:IE00BFMXYP42"], classification: etf("UK", "DIVERSIFIED", "GB"), note: "FTSE 100" },
  // Global equity
  { keys: ["symbol:VWRL.L", "symbol:VWRP.L", "symbol:VWRP", "symbol:VWRD.L", "isin:IE00B3RBWM25", "isin:IE00BK5BQT80"], classification: etf("GLOBAL", "DIVERSIFIED"), note: "FTSE All-World" },
  { keys: ["symbol:SWDA.L", "symbol:IWDA.L", "symbol:IWRD.L", "symbol:VHVG.L", "symbol:HMWO.L", "isin:IE00B4L5Y983"], classification: etf("GLOBAL", "DIVERSIFIED"), note: "MSCI World / developed world" },
  { keys: ["symbol:WLDS.L"], classification: etf("GLOBAL", "DIVERSIFIED"), note: "MSCI World Small Cap" },
  { keys: ["symbol:MGT.PA"], classification: etf("GLOBAL", "DIVERSIFIED"), note: "Dow Jones Global Titans 50" },
  // Sector funds
  { keys: ["symbol:XDWH.L"], classification: etf("GLOBAL", "HEALTH_CARE"), note: "MSCI World Health Care" },
  { keys: ["symbol:INRG.L"], classification: etf("GLOBAL", "UTILITIES"), note: "Global clean energy (mostly utilities and equipment makers)" },
  // Europe ex UK
  { keys: ["symbol:VERX.L"], classification: etf("EUROPE_EX_UK", "DIVERSIFIED"), note: "FTSE Developed Europe ex UK" },
  // Multi-asset
  { keys: ["symbol:VNGA80.MI"], classification: { assetClass: "MULTI_ASSET", vehicle: "ETF", sector: "DIVERSIFIED", region: "GLOBAL" }, note: "Vanguard LifeStrategy 80% Equity" },
  // India
  { keys: ["symbol:NDIA.L", "symbol:FRIN.L", "symbol:IIND.L", "isin:IE00BZCQB185"], classification: etf("EMERGING", "DIVERSIFIED", "IN"), note: "MSCI / FTSE India" },
  // Emerging markets
  { keys: ["symbol:VFEM.L", "symbol:VFEG.L", "symbol:EMIM.L", "isin:IE00B3VVMM84", "isin:IE00BKM4GZ66"], classification: etf("EMERGING", "DIVERSIFIED"), note: "Emerging markets" },
  // Physical gold ETCs
  { keys: ["symbol:SGLN.L", "symbol:IGLN.L", "symbol:SGLD.L", "symbol:PHGP.L", "symbol:PHAU.L", "isin:IE00B4ND3602", "isin:IE00B579F325"], classification: gold, note: "Physical gold" },
  // Broad commodity funds
  { keys: ["symbol:ROLG.L"], classification: commodityFund, note: "Bloomberg Enhanced Roll Yield commodity swap" },

  // US single stocks (GICS sectors)
  { keys: ["symbol:NVDA"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:AMD"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:AVGO"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:MU"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:INTC"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:QCOM"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:MRVL"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:SMCI"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:SNDK"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:WDC"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:ANET"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:MSFT"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:AAPL"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:ORCL"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:PLTR"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:CRM"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:ADBE"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:CRWD"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:TSM"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY", "EMERGING", "TW"), note: "Taiwan ADR" },
  { keys: ["symbol:ASML"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY", "EUROPE_EX_UK", "NL"), note: "ASML New York line" },
  { keys: ["symbol:ARM"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY", "UK", "GB"), note: "Arm Holdings ADS" },
  { keys: ["symbol:GOOGL", "symbol:GOOG"], currency: "USD", classification: stock("COMMUNICATION_SERVICES") },
  { keys: ["symbol:META"], currency: "USD", classification: stock("COMMUNICATION_SERVICES") },
  { keys: ["symbol:NFLX"], currency: "USD", classification: stock("COMMUNICATION_SERVICES") },
  { keys: ["symbol:AMZN"], currency: "USD", classification: stock("CONSUMER_DISCRETIONARY") },
  { keys: ["symbol:TSLA"], currency: "USD", classification: stock("CONSUMER_DISCRETIONARY") },
  { keys: ["symbol:BRK.B", "symbol:BRK-B"], currency: "USD", classification: stock("FINANCIALS") },
  { keys: ["symbol:JPM"], currency: "USD", classification: stock("FINANCIALS") },
  { keys: ["symbol:V"], currency: "USD", classification: stock("FINANCIALS") },
  { keys: ["symbol:MA"], currency: "USD", classification: stock("FINANCIALS") },
  { keys: ["symbol:UNH"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:LLY"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:JNJ"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:PFE"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:MRNA"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:EXAS"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:RPTX"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:XOM"], currency: "USD", classification: stock("ENERGY") },
  { keys: ["symbol:ACB"], currency: "USD", classification: stock("HEALTH_CARE", "OTHER", "CA"), note: "Aurora Cannabis (Canada)" },

  // Information technology
  { keys: ["symbol:ALAB"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:COHR"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:MXL"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:PATH"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY") },
  { keys: ["symbol:BB"], currency: "USD", classification: stock("INFORMATION_TECHNOLOGY", "OTHER", "CA"), note: "BlackBerry (Canada)" },
  { keys: ["symbol:ASML.AS"], currency: "EUR", classification: stock("INFORMATION_TECHNOLOGY", "EUROPE_EX_UK", "NL"), note: "ASML Amsterdam line" },
  // Communication services
  { keys: ["symbol:RUM"], currency: "USD", classification: stock("COMMUNICATION_SERVICES") },
  { keys: ["symbol:AMC"], currency: "USD", classification: stock("COMMUNICATION_SERVICES") },
  { keys: ["symbol:SPOT"], currency: "USD", classification: stock("COMMUNICATION_SERVICES", "EUROPE_EX_UK", "LU"), note: "Spotify Technology S.A." },
  // Industrials
  { keys: ["symbol:VRT"], currency: "USD", classification: stock("INDUSTRIALS") },
  { keys: ["symbol:GD"], currency: "USD", classification: stock("INDUSTRIALS") },
  { keys: ["symbol:NKLAQ", "symbol:NKLA"], currency: "USD", classification: stock("INDUSTRIALS"), note: "Nikola (delisted)" },
  { keys: ["symbol:EZJ.L"], classification: stock("INDUSTRIALS", "UK", "GB"), note: "easyJet" },
  // Consumer discretionary
  { keys: ["symbol:ABNB"], currency: "USD", classification: stock("CONSUMER_DISCRETIONARY") },
  { keys: ["symbol:LCID"], currency: "USD", classification: stock("CONSUMER_DISCRETIONARY") },
  { keys: ["symbol:RIVN"], currency: "USD", classification: stock("CONSUMER_DISCRETIONARY") },
  { keys: ["symbol:BABA"], currency: "USD", classification: stock("CONSUMER_DISCRETIONARY", "EMERGING", "CN"), note: "Alibaba ADR" },
  { keys: ["symbol:P911.DE"], currency: "EUR", classification: stock("CONSUMER_DISCRETIONARY", "EUROPE_EX_UK", "DE"), note: "Porsche AG preference shares" },
  { keys: ["symbol:ROO.L"], classification: stock("CONSUMER_DISCRETIONARY", "UK", "GB"), note: "Deliveroo (delisted)" },
  // Consumer staples
  { keys: ["symbol:MO"], currency: "USD", classification: stock("CONSUMER_STAPLES") },
  { keys: ["symbol:BYND"], currency: "USD", classification: stock("CONSUMER_STAPLES") },
  { keys: ["symbol:AQB"], currency: "USD", classification: stock("CONSUMER_STAPLES") },
  // Financials
  { keys: ["symbol:COIN"], currency: "USD", classification: stock("FINANCIALS") },
  { keys: ["symbol:PSTH"], currency: "USD", classification: stock("FINANCIALS"), note: "Pershing Square Tontine (SPAC, delisted)" },
  // Real estate
  { keys: ["symbol:PURP.L"], classification: stock("REAL_ESTATE", "UK", "GB"), note: "Purplebricks (delisted)" },
  // Health care: pharmaceuticals, biotechnology, tools, services
  { keys: ["symbol:BMY"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:REGN"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:VRTX"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:INCY"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:IONS"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:SRPT"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:TMO"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:VEEV"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:TDOC"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:ACCD"], currency: "USD", classification: stock("HEALTH_CARE"), note: "Accolade (delisted)" },
  { keys: ["symbol:ONEM"], currency: "USD", classification: stock("HEALTH_CARE"), note: "1Life Healthcare (delisted)" },
  { keys: ["symbol:SGFY"], currency: "USD", classification: stock("HEALTH_CARE"), note: "Signify Health (delisted)" },
  { keys: ["symbol:ADPT"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:ARCT"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:BEAM"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:EDIT"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:NTLA"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:VERV"], currency: "USD", classification: stock("HEALTH_CARE"), note: "Verve Therapeutics (delisted)" },
  { keys: ["symbol:FATE"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:IOVA"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:MCRB"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:SYRS"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:SURF"], currency: "USD", classification: stock("HEALTH_CARE"), note: "Surface Oncology (delisted)" },
  { keys: ["symbol:CDXS"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:DNA"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:TWST"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:TXG"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:PACB"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:QSI"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:MASS"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:CELL"], currency: "USD", classification: stock("HEALTH_CARE"), note: "PhenomeX (delisted)" },
  { keys: ["symbol:SLGC"], currency: "USD", classification: stock("HEALTH_CARE"), note: "SomaLogic (delisted)" },
  { keys: ["symbol:NSTGQ", "symbol:NSTG"], currency: "USD", classification: stock("HEALTH_CARE"), note: "NanoString (delisted)" },
  { keys: ["symbol:CDNA"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:CSTL"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:GH"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:VCYT"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:PSNL"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:NVTAQ", "symbol:NVTA"], currency: "USD", classification: stock("HEALTH_CARE"), note: "Invitae (delisted)" },
  { keys: ["symbol:BFLY"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:CERS"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:SDGR"], currency: "USD", classification: stock("HEALTH_CARE") },
  { keys: ["symbol:CGEN"], currency: "USD", classification: stock("HEALTH_CARE", "OTHER", "IL"), note: "Compugen (Israel)" },
  { keys: ["symbol:CRSP"], currency: "USD", classification: stock("HEALTH_CARE", "EUROPE_EX_UK", "CH"), note: "CRISPR Therapeutics AG (Switzerland)" },
  { keys: ["symbol:NVS"], currency: "USD", classification: stock("HEALTH_CARE", "EUROPE_EX_UK", "CH"), note: "Novartis ADR" },
  { keys: ["symbol:ROP.SE"], currency: "CHF", classification: stock("HEALTH_CARE", "EUROPE_EX_UK", "CH"), note: "Roche" }
];
