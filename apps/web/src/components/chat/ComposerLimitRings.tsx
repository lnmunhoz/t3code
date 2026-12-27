import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import {
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  type LimitPool,
  type LimitPoolWindow,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { Link } from "@tanstack/react-router";
import { useGT, useMessages } from "gt-react";
import { memo } from "react";

import { useClientSettings, usePrimarySettings } from "../../hooks/useSettings";
import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { formatUpcomingTimestamp } from "../../timestampFormat";
import { providerClients } from "../settings/providerDriverMeta";
import { Separator } from "../ui/separator";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { barColor } from "../usage/UsageLimits";
import { readUsagePagePreferences, saveUsagePagePreferences } from "../usage/usagePagePreferences";
import { ComposerControl } from "./ComposerControl";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { nextPoolReset } from "./ThreadDetailsUsage.logic";

function openUsageLimits() {
  saveUsagePagePreferences({ ...readUsagePagePreferences(), metric: "limits" });
}

// Only native Claude windows use seven_day to tell the general weekly allowance from model-scoped ones.
function headlineWindows(pool: LimitPool, windows: readonly LimitPoolWindow[]) {
  const session = windows.find((window) => window.kind === "session");
  const weekly = windows.find(
    (window) =>
      window.kind === "weekly" && (pool.driver !== "claudeAgent" || window.id === "seven_day"),
  );
  const headline = [session, weekly].filter((window) => window !== undefined);
  return headline.length > 0 ? headline : windows.slice(0, 1);
}

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/**
 * One ring per provider with limits, filled by the tightest of its session and weekly windows.
 * `gutter` stacks them beside the composer card, each with the time left until its weekly reset;
 * the strip keeps them only on phones, where the lane has no gutter.
 */
export const ComposerLimitRings = memo(function ComposerLimitRings({
  environmentId,
  placement,
}: {
  readonly environmentId: EnvironmentId;
  readonly placement: "strip" | "gutter";
}) {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}:00Z`);
  const local = new Map([...presentations].filter(([id]) => id === environmentId));
  const pools = collectLimitPools(collectLimitAccounts(local), now).filter(
    (pool) => pool.windows.length > 0,
  );
  if (pools.length === 0) return null;
  if (placement === "gutter") {
    return (
      <div
        className="absolute right-full bottom-1.5 hidden flex-col items-start gap-1 sm:flex"
        data-composer-context-control
      >
        {pools.map((pool) => (
          <LimitRing key={pool.driver} pool={pool} now={now} tooltipSide="right" showWeeklyReset />
        ))}
      </div>
    );
  }
  return (
    <div className="contents sm:hidden">
      <Separator orientation="vertical" className="mx-0.5 h-3.5!" data-composer-context-control />
      <div className="flex shrink-0 items-center" data-composer-context-control>
        {pools.map((pool) => (
          <LimitRing key={pool.driver} pool={pool} now={now} tooltipSide="top" />
        ))}
      </div>
    </div>
  );
});

function LimitRing({
  pool,
  now,
  tooltipSide,
  showWeeklyReset = false,
}: {
  readonly pool: LimitPool;
  readonly now: number;
  readonly tooltipSide: "top" | "right";
  readonly showWeeklyReset?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const label = providerClients.get(pool.driver)?.label ?? String(pool.driver);
  const windows = displayLimitWindows(pool);
  const left = Math.min(...headlineWindows(pool, windows).map((window) => window.remainingPercent));
  const displayed = usageLimitDisplayPercent(left, showUsed);
  const weekly = headlineWindows(pool, windows).find((window) => window.kind === "weekly");
  const weeklyReset = weekly && showWeeklyReset ? nextPoolReset(weekly, now) : null;
  const weeklyIn = weeklyReset ? weeklyReset.at - now : null;
  // One unit at most three characters wide, so the column still fits the gutter at full chat width.
  const weeklyHours = weeklyIn === null ? null : Math.max(1, Math.ceil(weeklyIn / HOUR));
  const weeklyLabel =
    weeklyIn === null || weeklyHours === null
      ? null
      : weeklyHours >= 24
        ? gt`${{ days: Math.floor(weeklyIn / DAY) || 1 }}d`
        : gt`${{ hours: weeklyHours }}h`;
  const color = left <= 10 ? "var(--error)" : left <= 20 ? "var(--warning)" : barColor(pool.driver);
  const ariaValue = showUsed ? gt`${{ used: displayed }}% used` : gt`${{ left }}% left`;
  const lines = windows.map((window) => {
    const windowLeft = window.remainingPercent;
    const used = usageLimitDisplayPercent(windowLeft, showUsed);
    const title = showUsed
      ? gt`${{ label: window.label }}: ${{ used }}% used`
      : gt`${{ label: window.label }}: ${{ left: windowLeft }}% left`;
    const next = nextPoolReset(window, now);
    if (!next) return { key: `${window.kind}:${window.id}`, title, reset: null };
    const duration = formatDuration(next.at - now, m);
    const time = formatUpcomingTimestamp(
      new Date(next.at).toISOString(),
      timestampFormat,
      now,
      undefined,
      m,
    );
    return {
      key: `${window.kind}:${window.id}`,
      title,
      reset:
        window.members.length > 1
          ? gt`+${{ percent: next.restoresPercent }}% in ${{ duration }} · ${{ time }}`
          : gt`Resets in ${{ duration }} · ${{ time }}`,
    };
  });
  return (
    <SharedTooltipTrigger
      side={tooltipSide}
      render={
        <ComposerControl
          size="xs"
          className={weeklyLabel ? "gap-1 ps-px pe-0.5" : "px-1"}
          render={
            <Link
              to="/usage"
              onClick={openUsageLimits}
              aria-label={gt`${{ label }}: ${{ value: ariaValue }}`}
            />
          }
        />
      }
      label={
        <div className="flex flex-col gap-0.5 text-muted-foreground">
          <span className="font-medium text-foreground">{label}</span>
          {lines.map((line) => (
            <span key={line.key} className="flex flex-col">
              <span className="text-foreground">{line.title}</span>
              {line.reset ? <span>{line.reset}</span> : null}
            </span>
          ))}
          <span>{gt`Open usage`}</span>
        </div>
      }
    >
      <span className="relative inline-flex size-5 items-center justify-center" style={{ color }}>
        <svg aria-hidden viewBox="0 0 20 20" className="absolute inset-0 size-5 -rotate-90">
          <circle
            cx="10"
            cy="10"
            r="9"
            fill="none"
            stroke="currentColor"
            strokeOpacity={0.22}
            strokeWidth="2"
          />
          {displayed > 0 ? (
            <circle
              cx="10"
              cy="10"
              r="9"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              pathLength={100}
              strokeDasharray={`${displayed} 100`}
            />
          ) : null}
        </svg>
        <ProviderInstanceIcon driverKind={pool.driver} displayName={label} iconClassName="size-3" />
      </span>
      {weeklyLabel ? (
        <span className="text-3xs text-muted-foreground tabular-nums">{weeklyLabel}</span>
      ) : null}
    </SharedTooltipTrigger>
  );
}
