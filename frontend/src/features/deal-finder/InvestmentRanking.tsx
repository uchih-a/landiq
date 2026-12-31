/**
 * Deal Finder — illustrative county investment ranking card (Prompt 4).
 *
 * Horizontal stacked bar chart where each segment length is `score * weight`
 * so the full bar length equals the composite score (unlike the reference
 * static PNG which stacked unweighted 0..1 scores).
 *
 * Interactive features:
 *  - Collapsible card (open by default)
 *  - Legend click toggles dimensions on/off and rescales remaining weights
 *  - Collapsible "Adjust weights" panel with 5 sliders normalised to 100% + Reset
 *  - Clicking a county bar calls `onSelectCounty` (clicking again clears to 'all')
 *  - Visually hidden HTML <table> for screen readers
 *  - Loading, error-with-retry, and empty states
 */
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  Bar,
  BarChart,
  LabelList,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { EmptyState, LoadingSkeleton, ValuationCard } from '@/components';
import { useCountyInvestmentRanking } from '@/lib/api/hooks';
import type { InvestmentDimension } from '@/lib/api/types';
import { formatCompactMoney } from '@/lib/currency/format';
import { useLocale } from '@/lib/i18n/useLocale';
import {
  CHART_COLOR_ON_SURFACE,
  CHART_COLOR_ON_SURFACE_VARIANT,
  INVESTMENT_SEGMENT_COLORS,
} from '@/lib/ui/chart-tokens';

import {
  INVESTMENT_DIMENSIONS,
  nextCountySelection,
  normalizeWeights,
  rerankCounties,
  selectTopN,
  type DimensionWeights,
  type RankedCountyItem,
} from './investmentHelpers';

interface InvestmentRankingProps {
  selectedCounty: string;
  onSelectCounty: (county: string) => void;
  allValue?: string;
}

interface ChartDatum {
  county: string;
  n_listings: number;
  median_price_per_acre_ksh: number;
  composite: number;
  rank: number;
  rawScores: Record<InvestmentDimension, number>;
  affordability: number;
  amenities: number;
  accessibility: number;
  infrastructure: number;
  proximity: number;
}

interface CustomTooltipProps {
  active?: boolean;
  payload?: Array<{ payload?: ChartDatum }>;
  weights: DimensionWeights;
  locale: string;
}

function InvestmentTooltip({ active, payload, weights, locale }: CustomTooltipProps) {
  const { t } = useTranslation();
  if (!active || !payload || payload.length === 0 || !payload[0]?.payload) {
    return null;
  }
  const d = payload[0].payload;
  return (
    <div className="rounded-lg border border-outline-variant bg-surface-container-lowest p-3 shadow-md text-xs max-w-[260px]">
      <div className="font-semibold text-on-surface">
        #{d.rank} {d.county}
      </div>
      <div className="text-secondary mt-0.5 mb-2">
        {t('deals.inv.axisMeta', {
          n: d.n_listings.toLocaleString(locale),
          price: formatCompactMoney(d.median_price_per_acre_ksh),
        })}
      </div>
      <div className="space-y-1">
        {INVESTMENT_DIMENSIONS.map((dim) => {
          const w = weights[dim];
          const raw = d.rawScores[dim];
          const contrib = d[dim];
          return (
            <div key={dim} className="flex items-center justify-between gap-3">
              <span className="flex items-center gap-1.5 text-on-surface-variant">
                <span
                  className="inline-block w-2.5 h-2.5 rounded-sm shrink-0"
                  style={{ backgroundColor: INVESTMENT_SEGMENT_COLORS[dim] }}
                />
                <span>{t(`deals.inv.dim.${dim}`)}</span>
              </span>
              <span className="tabular-nums text-on-surface whitespace-nowrap">
                {raw.toFixed(2)} × {(w * 100).toFixed(0)}% = {contrib.toFixed(3)}
              </span>
            </div>
          );
        })}
      </div>
      <div className="mt-2 pt-1.5 border-t border-outline-variant/60 flex items-center justify-between font-semibold text-on-surface">
        <span>{t('deals.inv.totalScore')}</span>
        <span className="tabular-nums">{d.composite.toFixed(3)}</span>
      </div>
    </div>
  );
}

interface CustomYAxisTickProps {
  x?: number;
  y?: number;
  payload?: { value: string };
  byCounty: Map<string, ChartDatum>;
  selectedCounty: string;
  locale: string;
}

function CountyYAxisTick({
  x = 0,
  y = 0,
  payload,
  byCounty,
  selectedCounty,
  locale,
}: CustomYAxisTickProps) {
  const { t } = useTranslation();
  const county = payload?.value ?? '';
  const datum = byCounty.get(county);
  const isSelected = county === selectedCounty;

  return (
    <g transform={`translate(${x},${y})`}>
      <text
        x={-8}
        y={datum ? -4 : 4}
        textAnchor="end"
        fill={isSelected ? CHART_COLOR_ON_SURFACE : CHART_COLOR_ON_SURFACE_VARIANT}
        fontWeight={isSelected ? 700 : 500}
        fontSize={12}
      >
        {county}
      </text>
      {datum && (
        <text
          x={-8}
          y={11}
          textAnchor="end"
          fill={CHART_COLOR_ON_SURFACE_VARIANT}
          fontSize={10}
          className="hidden sm:block"
        >
          {t('deals.inv.axisMeta', {
            n: datum.n_listings.toLocaleString(locale),
            price: formatCompactMoney(datum.median_price_per_acre_ksh),
          })}
        </text>
      )}
    </g>
  );
}

export function InvestmentRanking({
  selectedCounty,
  onSelectCounty,
  allValue = 'all',
}: InvestmentRankingProps) {
  const { t } = useTranslation();
  const locale = useLocale();
  const query = useCountyInvestmentRanking();

  const [isOpen, setIsOpen] = useState(true);
  const [weightsOpen, setWeightsOpen] = useState(false);
  const [enabled, setEnabled] = useState<Record<InvestmentDimension, boolean>>({
    affordability: true,
    amenities: true,
    accessibility: true,
    infrastructure: true,
    proximity: true,
  });
  const [rawWeights, setRawWeights] = useState<DimensionWeights | null>(null);

  // Seed sliders from the API's default weights once loaded.
  useEffect(() => {
    if (query.data?.weights && rawWeights === null) {
      setRawWeights({
        affordability: query.data.weights.affordability,
        amenities: query.data.weights.amenities,
        accessibility: query.data.weights.accessibility,
        infrastructure: query.data.weights.infrastructure,
        proximity: query.data.weights.proximity,
      });
    }
  }, [query.data?.weights, rawWeights]);

  const activeRawWeights: DimensionWeights = useMemo(
    () =>
      rawWeights ??
      query.data?.weights ?? {
        affordability: 0,
        amenities: 0,
        accessibility: 0,
        infrastructure: 0,
        proximity: 0,
      },
    [rawWeights, query.data?.weights],
  );

  const { weights: normalizedWeights, allZero } = useMemo(
    () => normalizeWeights(activeRawWeights, enabled),
    [activeRawWeights, enabled],
  );

  const rankedAll: RankedCountyItem[] = useMemo(() => {
    const counties = query.data?.counties ?? [];
    if (counties.length === 0) return [];
    return rerankCounties(counties, normalizedWeights);
  }, [query.data?.counties, normalizedWeights]);

  const top5 = useMemo(() => selectTopN(rankedAll, 5), [rankedAll]);

  const chartData: ChartDatum[] = useMemo(
    () =>
      top5.map((item) => ({
        county: item.county,
        n_listings: item.n_listings,
        median_price_per_acre_ksh: item.median_price_per_acre_ksh,
        composite: item.composite,
        rank: item.rank,
        rawScores: item.rawScores,
        affordability: item.contributions.affordability,
        amenities: item.contributions.amenities,
        accessibility: item.contributions.accessibility,
        infrastructure: item.contributions.infrastructure,
        proximity: item.contributions.proximity,
      })),
    [top5],
  );

  const byCounty = useMemo(
    () => new Map(chartData.map((d) => [d.county, d])),
    [chartData],
  );

  const selectedEntry = useMemo(
    () =>
      selectedCounty !== allValue
        ? rankedAll.find((r) => r.county === selectedCounty) ?? null
        : null,
    [rankedAll, selectedCounty, allValue],
  );

  const selectedOutsideTop5 =
    selectedEntry != null && !top5.some((r) => r.county === selectedEntry.county);

  const handleToggleDimension = (dim: InvestmentDimension) => {
    setEnabled((prev) => ({ ...prev, [dim]: !prev[dim] }));
  };

  const handleResetWeights = () => {
    if (query.data?.weights) {
      setRawWeights({ ...query.data.weights });
    }
    setEnabled({
      affordability: true,
      amenities: true,
      accessibility: true,
      infrastructure: true,
      proximity: true,
    });
  };

  const handleBarClick = (county: string | undefined) => {
    if (!county) return;
    onSelectCounty(nextCountySelection(selectedCounty, county, allValue));
  };

  return (
    <ValuationCard className="p-4 md:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 className="font-outfit text-lg font-medium text-on-surface tracking-tight">
            {t('deals.inv.title')}
          </h2>
          <p className="text-caption-sm text-secondary mt-0.5 leading-relaxed">
            {t('deals.inv.subtitle')}
          </p>
        </div>
        <button
          type="button"
          onClick={() => setIsOpen((v) => !v)}
          aria-expanded={isOpen}
          className="inline-flex items-center gap-1 rounded-full border border-outline-variant bg-surface-container-low px-3 py-1.5 text-xs font-medium text-on-surface hover:bg-surface-container transition-colors"
        >
          <span>{isOpen ? t('deals.inv.collapse') : t('deals.inv.expand')}</span>
          <span className="material-symbols-outlined text-[16px]" aria-hidden="true">
            {isOpen ? 'expand_less' : 'expand_more'}
          </span>
        </button>
      </div>

      {isOpen && (
        <div className="mt-4">
          {query.isLoading ? (
            <LoadingSkeleton className="h-[260px] w-full rounded-xl" />
          ) : query.isError ? (
            <EmptyState
              icon="error"
              title={t('deals.inv.loadFailed')}
              message={query.error instanceof Error ? query.error.message : t('common.error')}
              actionLabel={t('common.retry')}
              onAction={() => {
                void query.refetch();
              }}
            />
          ) : chartData.length === 0 ? (
            <EmptyState
              icon="bar_chart"
              title={t('deals.inv.title')}
              message={t('deals.inv.empty')}
            />
          ) : (
            <>
              {/* Legend toggles + Adjust weights toggle */}
              <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
                <div className="flex flex-wrap items-center gap-2">
                  {INVESTMENT_DIMENSIONS.map((dim) => {
                    const isOn = enabled[dim];
                    const pct = Math.round(normalizedWeights[dim] * 100);
                    return (
                      <button
                        key={dim}
                        type="button"
                        onClick={() => handleToggleDimension(dim)}
                        aria-pressed={isOn}
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs transition-opacity ${
                          isOn
                            ? 'border-outline-variant bg-surface-container-lowest text-on-surface'
                            : 'border-outline-variant/50 bg-surface-container-low text-secondary opacity-50 line-through'
                        }`}
                      >
                        <span
                          className="inline-block w-2.5 h-2.5 rounded-sm"
                          style={{ backgroundColor: INVESTMENT_SEGMENT_COLORS[dim] }}
                        />
                        <span>{t(`deals.inv.dim.${dim}`)}</span>
                        <span className="tabular-nums text-secondary">({pct}%)</span>
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  onClick={() => setWeightsOpen((v) => !v)}
                  aria-expanded={weightsOpen}
                  className="inline-flex items-center gap-1 rounded-full border border-outline-variant bg-surface-container-low px-3 py-1 text-xs font-medium text-on-surface hover:bg-surface-container transition-colors"
                >
                  <span className="material-symbols-outlined text-[15px]" aria-hidden="true">
                    tune
                  </span>
                  <span>{t('deals.inv.adjustWeights')}</span>
                </button>
              </div>

              {/* Collapsible weights sliders panel */}
              {weightsOpen && (
                <div className="mb-4 rounded-xl border border-outline-variant/80 bg-surface-container-low p-3.5">
                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                    {INVESTMENT_DIMENSIONS.map((dim) => {
                      const val = activeRawWeights[dim];
                      const normPct = Math.round(normalizedWeights[dim] * 100);
                      return (
                        <label key={dim} className="flex flex-col gap-1 text-xs">
                          <span className="flex items-center justify-between text-on-surface">
                            <span className="font-medium">{t(`deals.inv.dim.${dim}`)}</span>
                            <span className="tabular-nums text-secondary">{normPct}%</span>
                          </span>
                          <input
                            type="range"
                            min={0}
                            max={1}
                            step={0.05}
                            value={enabled[dim] ? val : 0}
                            onChange={(e) => {
                              const nextVal = Number(e.target.value);
                              setEnabled((prev) => ({ ...prev, [dim]: true }));
                              setRawWeights((prev) => ({
                                ...(prev ?? activeRawWeights),
                                [dim]: nextVal,
                              }));
                            }}
                            aria-label={t(`deals.inv.dim.${dim}`)}
                            className="accent-primary cursor-pointer"
                          />
                        </label>
                      );
                    })}
                  </div>
                  <div className="mt-3 flex items-center justify-between gap-3">
                    <div className="text-caption-sm text-secondary">
                      {allZero && (
                        <span className="text-market-caution font-medium">
                          {t('deals.inv.allZeroWarning')}
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={handleResetWeights}
                      className="rounded-full border border-outline-variant bg-surface-container-lowest px-3 py-1 text-xs font-medium text-on-surface hover:bg-surface-container transition-colors"
                    >
                      {t('deals.inv.resetWeights')}
                    </button>
                  </div>
                </div>
              )}

              {!weightsOpen && allZero && (
                <p className="mb-3 text-caption-sm text-market-caution" role="status">
                  {t('deals.inv.allZeroWarning')}
                </p>
              )}

              {/* Selected county outside top 5 note */}
              {selectedOutsideTop5 && selectedEntry && (
                <p className="mb-2 text-caption-sm text-primary font-medium" role="status">
                  {t('deals.inv.outsideTop5', {
                    county: selectedEntry.county,
                    rank: selectedEntry.rank,
                    total: rankedAll.length,
                  })}
                </p>
              )}

              {/* Horizontal stacked bar chart */}
              <div className="h-[290px] w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart
                    data={chartData}
                    layout="vertical"
                    margin={{ top: 8, right: 56, left: 16, bottom: 8 }}
                    barCategoryGap={18}
                    onClick={(state) => {
                      const label =
                        typeof state?.activeLabel === 'string'
                          ? state.activeLabel
                          : undefined;
                      handleBarClick(label);
                    }}
                  >
                    <XAxis
                      type="number"
                      domain={[0, 'dataMax']}
                      tick={{ fontSize: 11, fill: CHART_COLOR_ON_SURFACE_VARIANT }}
                      tickFormatter={(v: number) => v.toFixed(2)}
                      axisLine={{ stroke: CHART_COLOR_ON_SURFACE_VARIANT }}
                      tickLine={false}
                    />
                    <YAxis
                      type="category"
                      dataKey="county"
                      width={150}
                      axisLine={false}
                      tickLine={false}
                      tick={(props) => (
                        <CountyYAxisTick
                          x={Number(props.x)}
                          y={Number(props.y)}
                          payload={props.payload}
                          byCounty={byCounty}
                          selectedCounty={selectedCounty}
                          locale={locale}
                        />
                      )}
                    />
                    <Tooltip
                      cursor={{ fill: 'rgba(157, 68, 0, 0.06)' }}
                      content={
                        <InvestmentTooltip
                          weights={normalizedWeights}
                          locale={locale}
                        />
                      }
                    />
                    {INVESTMENT_DIMENSIONS.map((dim, idx) => (
                      <Bar
                        key={dim}
                        dataKey={dim}
                        stackId="investment"
                        fill={INVESTMENT_SEGMENT_COLORS[dim]}
                        isAnimationActive={false}
                        className="cursor-pointer"
                        onClick={(barData) => {
                          const countyName =
                            (barData as unknown as { payload?: ChartDatum })?.payload
                              ?.county ?? (barData as unknown as { county?: string })?.county;
                          handleBarClick(countyName);
                        }}
                      >
                        {idx === INVESTMENT_DIMENSIONS.length - 1 && (
                          <LabelList
                            dataKey="composite"
                            position="right"
                            formatter={(val: unknown) =>
                              typeof val === 'number' ? val.toFixed(3) : ''
                            }
                            style={{
                              fontSize: 11,
                              fontWeight: 600,
                              fill: CHART_COLOR_ON_SURFACE,
                            }}
                          />
                        )}
                      </Bar>
                    ))}
                  </BarChart>
                </ResponsiveContainer>
              </div>

              {/* Accessible screen-reader data table */}
              <table className="sr-only">
                <caption>{t('deals.inv.tableCaption')}</caption>
                <thead>
                  <tr>
                    <th scope="col">{t('deals.inv.colRank')}</th>
                    <th scope="col">{t('deals.inv.colCounty')}</th>
                    <th scope="col">{t('deals.inv.colMedian')}</th>
                    <th scope="col">{t('deals.inv.colComposite')}</th>
                  </tr>
                </thead>
                <tbody>
                  {top5.map((row) => (
                    <tr key={row.county}>
                      <td>{row.rank}</td>
                      <td>{row.county}</td>
                      <td>{formatCompactMoney(row.median_price_per_acre_ksh)}</td>
                      <td>{row.composite.toFixed(3)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      )}
    </ValuationCard>
  );
}
