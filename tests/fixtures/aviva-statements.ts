/**
 * Synthetic Aviva pension statements as `pdftotext -layout` writes them, for the unit tests of
 * src/lib/import/aviva-statement.ts and the loader's integration test. Every plan number, fund,
 * ISIN, date, and amount is invented; the ISINs' check digits agree.
 */

export const account = { institutionSlug: "aviva_mymoney", durableKey: "main", name: "Pension test", currency: "GBP" };
export const ONE = "GB00AAAAAAA6";
export const TWO = "GB00BBBBBBB2";
export const THREE = "GB00CCCCCCC8";
export const funds = {
  [ONE]: { name: "Fund One Managed" },
  [TWO]: { name: "Fund Two Global Equity", statementNames: ["Av MyM Fund Two"] },
  [THREE]: { name: "Fund Three World ex UK Index Tracker" }
};

/**
 * The older layout, as `pdftotext -layout` writes it: no pound signs in the rows, a
 * running balance, names wrapped over two lines, "Buy" and "SELL" as the PDF spells them.
 * The plan opens empty; 300 a month goes in, plus a transfer of 1,000.
 */
export const FIRST = [
  "Yearly statement for your Flexible Retirement Account",
  "This statement covers the period from 01 February 2011 to 31 January 2012. It shows completed",
  "Account number:                    AB1234567-001",
  "Summary                                                            01 February 2011     Since opening",
  "Value of your account at 08 February 2011                                     £0.00",
  "Payments in                                                              £1,600.00          £1,600.00",
  "Payments out                                                                 £0.00              £0.00",
  "Charges                                                                      £1.50              £1.50",
  "Interest                                                                     £0.00              £0.00",
  "Adjustments                                                                  £0.00              £0.00",
  "Value of your account at 31 January 2012                                  £1,735.70",
  "Investment name                             Investment     Number of     Price per          Value",
  "Av MyM Fund One Managed                     Select fund     579.5000     260.0000p      £1,506.70",
  "                                            range",
  "Av MyM Fund Two Global Equity               Select fund      90.0000     255.0000p        £229.50",
  "Cash                                                                                       -£0.50",
  "Total value of your Flexible Retirement Account                                         £1,735.70",
  "Date of       Description                                    Paid In (£)   Paid Out (£)  Balance (£)",
  "01/02/2011    Balance brought forward                                                          0.00",
  "01/03/2011    Employer Regular contribution                       300.00                     300.00",
  "01/03/2011    Buying GBP 200.00 Av MyM Fund One                                 -200.00      100.00",
  "              Managed",
  "01/03/2011    Buying GBP 100.00 Av MyM Fund Two Global                          -100.00        0.00",
  "              Equity",
  "06/03/2011    Aviva annual management charge                                      -1.50       -1.50",
  "08/03/2011    Sell 0.5000 @ GBP2.00 Av MyM Fund One                 1.00                      -0.50",
  "              Managed",
  "12/03/2011    Transfer In                                       1,000.00                     999.50",
  "12/03/2011    Buying GBP 1000.00 Av MyM Fund One                              -1,000.00       -0.50",
  "31/01/2012    Employer Regular contribution                       300.00                     299.50",
  "31/01/2012    Buying GBP 200.00 Av MyM Fund One                                 -200.00       99.50",
  "31/01/2012    Buying GBP 100.00 Av MyM Fund Two Global                          -100.00       -0.50",
  "31/01/2012    Balance carried forward                                                         -0.50",
  "  Buy / Sell   Order type   Transaction   Investment      ISIN        Number of   Unit / Share  Commission /  Total",
  `  Buy          Best         01/03/2011    Av MyM Fund One ${ONE}       100        200.00        0.00         200.00`,
  "                            11:59 PM      Managed",
  `  Buy          Best         01/03/2011    Av MyM Fund Two ${TWO}        50        200.00        0.00         100.00`,
  `  SELL         Best         07/03/2011    Av MyM Fund One ${ONE}       0.5        200.00        0.00           1.00`,
  `  Buy          Best         12/03/2011    Av MyM Fund One ${ONE}     400.0000     250.00        0.00       1,000.00`,
  `  Buy          Best         31/01/2012    Av MyM Fund One ${ONE}      80.0000     250.00        0.00         200.00`,
  `  Buy          Best         31/01/2012    Av MyM Fund Two ${TWO}      40.0000     250.00        0.00         100.00`
];

/**
 * The newer layout. It repeats the last three rows of the statement before it, holds
 * Fund Two through the year without a trade, and has two identical sales on one day.
 */
export const SECOND = [
  "Scheme name - Example Ltd MyMoney Plan",
  "Account number - AB1234567",
  "Summary                                                        Money out      Money in",
  "Total amount of money in your pension plan on 1 February 2012                 £1,735.70",
  "Payments in this year                                                           £300.00",
  "Your employer has added                                                         £300.00",
  "Payments out this year                                             £0.00",
  "Charges this year                                                  £2.00",
  "Interest this year                                                                £0.10",
  "Adjustments this year                                                             £0.00",
  "Total amount of money in your pension plan on 31 January 2013                 £2,185.95",
  "Interest rate           Start date            End date            Interest",
  "4.50%                   01/02/2012            31/01/2013              0.10",
  "Investment name                                   Number of      Price per        Value",
  "Av MyM Fund One Managed                            378.5000      270.0000p    £1,021.95",
  "Av MyM Fund Two Global Equity                       90.0000      260.0000p      £234.00",
  "Av MyM Fund Three World ex UK Index Tracker        300.0000      310.0000p      £930.00",
  "Total value of your Flexible Retirement Account as at 31 January 2013          £2,185.95",
  "   Date                          Type of contribution                          Amount",
  "31/01/2012                 Employer Regular contribution                        £300.00",
  "31/01/2012        Buying GBP 200.00 Av MyM Fund One Managed                    -£200.00",
  "31/01/2012        Buying GBP 100.00 Av MyM Fund Two Global Equity              -£100.00",
  "03/02/2012                            Interest                                   £0.10",
  "06/02/2012                 Aviva annual management charge                       -£2.00",
  "07/02/2012        Sell 1.0000 @ GBP2.40 Av MyM Fund One Managed                  £2.40",
  "10/02/2012        Buying GBP 300.00 Av MyM Fund Three World ex UK Index Tracker -£300.00",
  "10/02/2012                 Employer Regular contribution                        £300.00",
  "19/08/2012        Sell 100.0000 @ GBP2.50 Av MyM Fund One Managed              £250.00",
  "19/08/2012        Sell 100.0000 @ GBP2.50 Av MyM Fund One Managed              £250.00",
  "20/08/2012        Buy 200.0000 @ GBP2.50 Av MyM Fund Three World ex UK Index Tracker   -£500.00",
  "Buy /Sell  Order   Transaction        Investment name            ISIN       Number   Unit/   Charges   Value",
  `SELL       Best    06/02/2012    Av MyM Fund One Managed      ${ONE}     1.0000   240.00    0.00      2.40`,
  `BUY        Best    10/02/2012    Av MyM Fund Three World      ${THREE}   100.0000   300.00    0.00    300.00`,
  "                                 ex UK Index Tracker",
  `SELL       Best    18/08/2012    Av MyM Fund One Managed      ${ONE}   100.0000   250.00    0.00    250.00`,
  `SELL       Best    18/08/2012    Av MyM Fund One Managed      ${ONE}   100.0000   250.00    0.00    250.00`,
  `BUY        Best    20/08/2012    Av MyM Fund Three World      ${THREE}   200.0000   250.00    0.00    500.00`
];

/**
 * The year after SECOND, in its layout: it repeats one row of SECOND, sells half a unit to pay
 * the charge, and buys more of Fund Three with the year's contribution.
 */
export const THIRD = [
  "Scheme name - Example Ltd MyMoney Plan",
  "Account number - AB1234567",
  "Summary                                                        Money out      Money in",
  "Total amount of money in your pension plan on 1 February 2013                 £2,185.95",
  "Payments in this year                                                           £300.00",
  "Your employer has added                                                         £300.00",
  "Payments out this year                                             £0.00",
  "Charges this year                                                  £1.00",
  "Interest this year                                                                £0.00",
  "Adjustments this year                                                             £0.00",
  "Total amount of money in your pension plan on 31 January 2014                 £2,581.40",
  "Investment name                                   Number of      Price per        Value",
  "Av MyM Fund One Managed                            378.0000      280.0000p    £1,058.40",
  "Av MyM Fund Two Global Equity                       90.0000      270.0000p      £243.00",
  "Av MyM Fund Three World ex UK Index Tracker        400.0000      320.0000p    £1,280.00",
  "Total value of your Flexible Retirement Account as at 31 January 2014          £2,581.40",
  "   Date                          Type of contribution                          Amount",
  "20/08/2012        Buy 200.0000 @ GBP2.50 Av MyM Fund Three World ex UK Index Tracker   -£500.00",
  "06/02/2013                 Aviva annual management charge                       -£1.00",
  "06/02/2013        Sell 0.5000 @ GBP2.00 Av MyM Fund One Managed                  £1.00",
  "28/02/2013                 Employer Regular contribution                        £300.00",
  "28/02/2013        Buying GBP 300.00 Av MyM Fund Three World ex UK Index Tracker -£300.00",
  "Buy /Sell  Order   Transaction        Investment name            ISIN       Number   Unit/   Charges   Value",
  `SELL       Best    05/02/2013    Av MyM Fund One Managed      ${ONE}     0.5000   200.00    0.00      1.00`,
  `BUY        Best    28/02/2013    Av MyM Fund Three World      ${THREE}   100.0000   300.00    0.00    300.00`,
  "                                 ex UK Index Tracker"
];
