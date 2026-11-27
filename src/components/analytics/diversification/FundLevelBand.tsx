/**
 * The fund-level methodology band (DESIGN_SPEC "Fund-level view"): a full-width pale band
 * beside the map stating that each fund counts as one holding, with the static
 * "Look-through · v2" label where the future Fund level / Look-through control will sit.
 * No disabled-looking action and no suggested constituent weights in v1.
 */
export function FundLevelBand() {
  return (
    <section aria-labelledby="fund-level-title" className="panel panel-wash my-4 max-sm:my-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 id="fund-level-title" className="text-[15px] font-heavy tracking-[-0.012em]">
            Fund-level view
          </h2>
          <p className="mt-1 text-body text-muted">Each fund counts as one holding. Sector and region describe the fund as a whole.</p>
        </div>
        <span className="whitespace-nowrap rounded border border-line bg-paper px-[5px] py-0.5 text-[11px]">Look-through · v2</span>
      </div>
      <details className="disclosure mt-2">
        <summary>How funds and trading currency are classified</summary>
        <div className="mt-2 grid max-w-[880px] gap-2 text-compact text-muted">
          <p>
            A fund’s own holdings are not broken out here, because their weights are not known to Portfolytics. A GBP-priced S&amp;P 500 ETF counts as one
            holding: its sector is Diversified, its region is the United States, and its trading currency is GBP, even though it owns about 500 US companies
            priced in dollars.
          </p>
          <p>
            Trading currency is the currency in which an instrument is quoted. A fund priced in pounds can still invest in US shares, so currency exposure and
            region can differ.
          </p>
          <p>A later look-through view will combine each fund’s published composition, with its composition date and the share of the fund it covers.</p>
        </div>
      </details>
    </section>
  );
}
