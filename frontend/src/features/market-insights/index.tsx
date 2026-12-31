/**
 * Market Insights — full-width three-view Kenya map + deep-dive overlay +
 * county ranking + distance scatter.
 *
 * URL state: ?view=spatial|median|surface&county=&type=
 */
import { useCallback, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { EmptyState, PillButton, PillDropdown, ValuationCard } from '@/components';
import { useCountyBoundaries, useCountySummary } from '@/lib/api/hooks';
import type { CountySummaryRow } from '@/lib/api/types';
import { formatMoney } from '@/lib/currency/format';
import { useLocale } from '@/lib/i18n/useLocale';

import { CountyPriceGrid } from './CountyPriceGrid';
import { CountyRankList } from './CountyRankList';
import { PriceDistanceScatter } from './PriceDistanceScatter';
import { ALL_VALUE } from './helpers';
import type { MarketMapView } from './mapHelpers';

function parseViewParam(raw: string | null): MarketMapView {
  if (raw === 'median' || raw === 'surface') return raw;
  return 'spatial';
}

export default function MarketInsights() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const initialCounty = useMemo(() => {
    const v = searchParams.get('county');
    return v && v.trim() !== '' ? v : null;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const initialType = useMemo(() => {
    const v = searchParams.get('type');
    return v && v.trim() !== '' ? v : ALL_VALUE;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const initialView = useMemo(
    () => parseViewParam(searchParams.get('view')),
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );

  const [selectedCounty, setSelectedCounty] = useState<string | null>(initialCounty);
  const [propType, setPropType] = useState<string>(initialType);
  const [view, setView] = useState<MarketMapView>(initialView);

  const activePropType = propType === ALL_VALUE ? undefined : propType;
  const summaryQ = useCountySummary(activePropType);
  const boundariesQ = useCountyBoundaries();

  const syncUrl = useCallback(
    (next: { county?: string | null; type?: string; view?: MarketMapView }) => {
      const params = new URLSearchParams(searchParams);
      if (next.county !== undefined) {
        if (next.county) params.set('county', next.county);
        else params.delete('county');
      }
      if (next.type !== undefined) {
        if (next.type && next.type !== ALL_VALUE) params.set('type', next.type);
        else params.delete('type');
      }
      if (next.view !== undefined) {
        if (next.view === 'spatial') params.delete('view');
        else params.set('view', next.view);
      }
      setSearchParams(params, { replace: true });
    },
    [searchParams, setSearchParams],
  );

  const onCountySelect = useCallback(
    (county: string) => {
      setSelectedCounty(county);
      syncUrl({ county });
    },
    [syncUrl],
  );

  const onCloseDeepDive = useCallback(() => {
    setSelectedCounty(null);
    syncUrl({ county: null });
  }, [syncUrl]);

  const onPropTypeChange = useCallback(
    (v: string) => {
      setPropType(v);
      syncUrl({ type: v });
    },
    [syncUrl],
  );

  const onViewChange = useCallback(
    (v: MarketMapView) => {
      setView(v);
      syncUrl({ view: v });
    },
    [syncUrl],
  );

  const selectedRow: CountySummaryRow | null = selectedCounty
    ? (summaryQ.data?.counties.find(
        (c) => c.county.toLowerCase() === selectedCounty.toLowerCase(),
      ) ?? null)
    : null;

  const propTypeOptions = useMemo(() => {
    const base = [{ value: ALL_VALUE, label: t('market.allPropertyTypes') }];
    const types = summaryQ.data?.property_types ?? [];
    if (types.length === 0 && (summaryQ.isError || summaryQ.isLoading)) {
      return base;
    }
    return [
      ...base,
      ...types.map((pt) => ({ value: pt.name, label: `${pt.name} (${pt.n})` })),
    ];
  }, [summaryQ.data, summaryQ.isLoading, summaryQ.isError, t]);

  function handleSeeInDealFinder() {
    const params = new URLSearchParams();
    if (selectedCounty) params.set('county', selectedCounty);
    if (propType !== ALL_VALUE) params.set('type', propType);
    const qs = params.toString();
    navigate(qs ? `/deal-finder?${qs}` : '/deal-finder');
  }

  const noCounties =
    !summaryQ.isLoading &&
    !summaryQ.isError &&
    (summaryQ.data?.counties.length ?? 0) === 0;

  return (
    <div className="flex flex-col gap-space-xl p-margin max-w-[1400px] mx-auto">
      {/* Header */}
      <header className="flex flex-col gap-space-md pt-2">
        <div className="flex flex-col md:flex-row md:items-end md:justify-between gap-space-md">
          <div>
            <h1 className="font-outfit text-headline-page-mobile md:text-headline-page text-on-surface">
              {t('market.title')}
            </h1>
            <p className="mt-2 text-body-regular text-on-surface-variant">
              {t('market.subtitle')}
            </p>
          </div>
          <PillButton
            leadingIcon="local_offer"
            onClick={handleSeeInDealFinder}
            aria-label={t('market.seeInDealFinder')}
          >
            {t('market.seeInDealFinder')}
          </PillButton>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          {summaryQ.isError ? (
            <button
              type="button"
              onClick={() => summaryQ.refetch()}
              className="text-caption-sm text-market-overvalued underline underline-offset-2"
            >
              {t('market.optionsLoadFailed')} — {t('common.retry')}
            </button>
          ) : (
            <PillDropdown
              label={t('market.filterPropertyType')}
              leadingIcon="category"
              options={propTypeOptions}
              value={propType}
              onChange={onPropTypeChange}
            />
          )}
          {summaryQ.data &&
            summaryQ.data.unmapped_prop_type_rows != null &&
            summaryQ.data.unmapped_prop_type_rows > 0 && (
              <span className="text-caption-sm text-secondary italic">
                {t('market.unmappedPropTypes', {
                  n: summaryQ.data.unmapped_prop_type_rows,
                })}
              </span>
            )}
          {summaryQ.data?.data_quality === 'min_county_n_missing' && (
            <span className="text-caption-sm text-secondary italic">
              {t('market.minCountyNMissing')}
            </span>
          )}
        </div>
      </header>

      {noCounties ? (
        <EmptyState
          icon="filter_alt_off"
          title={t('market.emptyFilter')}
          message={t('market.emptyFilterMessage')}
          actionLabel={t('market.clearFilter')}
          onAction={() => onPropTypeChange(ALL_VALUE)}
        />
      ) : (
        <>
          {/* Full-width tall map card with deep-dive overlay */}
          <CountyPriceGrid
            summaryQ={summaryQ}
            boundariesQ={boundariesQ}
            propType={activePropType}
            view={view}
            onViewChange={onViewChange}
            selectedCounty={selectedCounty}
            onSelectCounty={onCountySelect}
            deepDive={
              selectedRow ? (
                <DeepDive row={selectedRow} onClose={onCloseDeepDive} />
              ) : undefined
            }
          />

          {/* Ranked list (full width) */}
          <CountyRankList
            summaryQ={summaryQ}
            selectedCounty={selectedCounty}
            onSelectCounty={onCountySelect}
          />

          {/* Price vs distance scatter (full width) */}
          <PriceDistanceScatter county={selectedCounty} propType={propType} />
        </>
      )}
    </div>
  );
}

function DeepDive({
  row,
  onClose,
}: {
  row: CountySummaryRow;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const locale = useLocale();
  return (
    <ValuationCard className="bg-surface-container-lowest/95 backdrop-blur-sm shadow-level-2">
      <div className="flex items-start justify-between gap-2 mb-3">
        <div>
          <h3 className="font-headline-section text-headline-section text-on-surface">
            {row.county}
          </h3>
          {row.n_below_min_county_n && (
            <span className="inline-block mt-1 px-2 py-0.5 rounded-full bg-surface-container-highest text-secondary text-caption-sm font-caption-sm">
              {t('market.smallSample')}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={onClose}
          aria-label={t('market.closeDeepDive')}
          className="w-7 h-7 rounded-full hover:bg-surface-container flex items-center justify-center text-secondary hover:text-on-surface"
        >
          <span className="material-symbols-outlined text-[18px]" aria-hidden="true">
            close
          </span>
        </button>
      </div>
      <div className="flex flex-col gap-3">
        <div>
          <div className="text-label-uppercase font-label-uppercase text-secondary mb-0.5">
            {t('market.medianPerAcre')}
          </div>
          <div className="font-outfit text-display-kpi-mobile text-on-surface font-light tracking-tight">
            {row.median_price_per_acre_ksh != null
              ? formatMoney(row.median_price_per_acre_ksh)
              : '—'}
          </div>
        </div>
        <div>
          <div className="text-label-uppercase font-label-uppercase text-secondary mb-0.5">
            {t('market.interquartileRange')}
          </div>
          <div className="text-body-medium font-body-medium text-on-surface">
            {row.q1_price_per_acre_ksh != null && row.q3_price_per_acre_ksh != null
              ? `${formatMoney(row.q1_price_per_acre_ksh)} – ${formatMoney(row.q3_price_per_acre_ksh)}`
              : '—'}
          </div>
        </div>
        <div>
          <div className="text-label-uppercase font-label-uppercase text-secondary mb-0.5">
            {t('market.listingsAnalysed')}
          </div>
          <div className="text-body-medium font-body-medium text-on-surface">
            {row.n_listings.toLocaleString(locale)}
          </div>
        </div>
      </div>
    </ValuationCard>
  );
}
