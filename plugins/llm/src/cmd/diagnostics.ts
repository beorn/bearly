/**
 * `bun llm pro --diagnostics` — speed, failure rate, and cost distribution
 * per model from ab-pro.jsonl. Display-only signals that the quality-first
 * leaderboard intentionally hides (km-bearly.llm-refactor Phase 1D).
 *
 * Plain-text mode prints three sections to stderr. JSON mode emits a
 * structured envelope on stdout (per output-mode contract).
 */

import { legsOf } from "../lib/dual-pro"
import {
  aggregateCosts,
  averageCost,
  deserializeCost,
  serializeCost,
  type CostFields,
  type ResolvedCost,
} from "../lib/cost"
import { formatCostColumns } from "../lib/format"
import { resolveResponseCost } from "../lib/pricing"
import type { FleetFailureReport } from "../lib/fleet-failure"
import { FLEET_WARN_MIN_CALLS, FLEET_WARN_RATE, readFleetFailureReport } from "../lib/fleet-failure"
import { emitJson, isJsonMode } from "../lib/output-mode"

/** Per-model speed report row. Sourced from successful ab-pro.jsonl entries. */
export interface DiagnosticsSpeedRow {
  model: string
  calls: number
  avgMs: number
  p50Ms: number
  p95Ms: number
}

/** Per-model failure-rate report row. Includes a warn flag when fail rate is suspicious. */
export interface DiagnosticsFailureRow {
  model: string
  calls: number
  successCalls: number
  failureRate: number
  warn: boolean
}

/** Per-model cost-distribution report row. Successful calls only. */
export interface DiagnosticsCostRow {
  model: string
  calls: number
  average: CostFields
  p50: CostFields
  p95: CostFields
  p99: CostFields
  coverage: { chargedKnown: number; listEquivalentKnown: number }
}

/** Aggregated diagnostics envelope — what `--diagnostics --json` emits. */
export interface DiagnosticsReport {
  status: "ok" | "empty"
  speed: DiagnosticsSpeedRow[]
  /** THIS DIRECTORY'S log only. Kept for back-compat; it is the sliver that
   *  hid two dead models. Read `fleetFailureRate` to answer "is a model
   *  failing" — see @i/1-instruments/24546. */
  failureRate: DiagnosticsFailureRow[]
  costDist: DiagnosticsCostRow[]
}

const SPEED_MIN_CALLS = 5
const COST_MIN_CALLS = 10
const FAILURE_WARN_RATE = 0.3
const FAILURE_WARN_MIN_CALLS = 20

/** Quantile of an unsorted numeric array, linear interpolation between samples. */
function quantile(values: number[], q: number): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  if (sorted.length === 1) return sorted[0]!
  const pos = (sorted.length - 1) * q
  const lo = Math.floor(pos)
  const hi = Math.ceil(pos)
  if (lo === hi) return sorted[lo]!
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo)
}

/**
 * Build the three diagnostic reports from raw ab-pro.jsonl entries. Pure —
 * no I/O, no side effects. Exported for testability and reuse.
 *
 * - Speed: avg/p50/p95 over successful calls; rows with calls ≥ 5.
 * - Failure rate: success/total per model; warn when >30% AND calls ≥ 20.
 * - Cost distribution: avg/p50/p95/p99 over successful calls; rows with calls ≥ 10.
 */
export function buildDiagnostics(entries: readonly import("../lib/dual-pro").AbProEntry[]): DiagnosticsReport {
  type Stat = { calls: number; success: number; durations: number[]; costs: ResolvedCost[] }
  const stats = new Map<string, Stat>()
  const bumpLeg = (leg?: import("../lib/dual-pro").AbProLegEntry) => {
    if (!leg?.model) return
    const s = stats.get(leg.model) ?? { calls: 0, success: 0, durations: [], costs: [] }
    s.calls += 1
    if (leg.ok) {
      s.success += 1
      if (leg.durationMs != null) s.durations.push(leg.durationMs)
      s.costs.push(
        leg.usage || leg.calls?.length
          ? resolveResponseCost({ ...leg, model: { modelId: leg.model } })
          : deserializeCost(leg),
      )
    }
    stats.set(leg.model, s)
  }
  // `legsOf` is the one definition of which legs an entry recorded. This loop
  // used to inline its own, and got it wrong twice: it counted the duplicated
  // v1 gpt/kimi keys ON TOP of a/b (three quarters of the corpus carries both),
  // and it never read leg d. See legsOf's docstring (@i/1-instruments/24546).
  for (const e of entries) for (const leg of legsOf(e)) bumpLeg(leg)

  const speed: DiagnosticsSpeedRow[] = []
  const failureRate: DiagnosticsFailureRow[] = []
  const costDist: DiagnosticsCostRow[] = []

  for (const [model, s] of stats) {
    if (s.success >= SPEED_MIN_CALLS && s.durations.length > 0) {
      const sum = s.durations.reduce((a, b) => a + b, 0)
      speed.push({
        model,
        calls: s.success,
        avgMs: sum / s.durations.length,
        p50Ms: quantile(s.durations, 0.5),
        p95Ms: quantile(s.durations, 0.95),
      })
    }
    const fr = s.calls > 0 ? (s.calls - s.success) / s.calls : 0
    failureRate.push({
      model,
      calls: s.calls,
      successCalls: s.success,
      failureRate: fr,
      warn: fr > FAILURE_WARN_RATE && s.calls >= FAILURE_WARN_MIN_CALLS,
    })
    if (s.success >= COST_MIN_CALLS) {
      const total = aggregateCosts(s.costs)
      const percentile = (q: number): CostFields => {
        const amount = (column: "charged" | "listEquivalent") => {
          const aggregate = total[column]
          if ("reason" in aggregate) return aggregate
          return {
            usd: quantile(
              s.costs.flatMap((cost) => {
                const value = cost[column]
                return "usd" in value ? [value.usd] : []
              }),
              q,
            ),
          }
        }
        return serializeCost({ ...total, charged: amount("charged"), listEquivalent: amount("listEquivalent") })
      }
      costDist.push({
        model,
        calls: s.success,
        average: serializeCost(averageCost(total, s.success)),
        p50: percentile(0.5),
        p95: percentile(0.95),
        p99: percentile(0.99),
        coverage: {
          chargedKnown: s.costs.filter((cost) => "usd" in cost.charged).length,
          listEquivalentKnown: s.costs.filter((cost) => "usd" in cost.listEquivalent).length,
        },
      })
    }
  }

  speed.sort((a, b) => a.avgMs - b.avgMs)
  failureRate.sort((a, b) => b.failureRate - a.failureRate || b.calls - a.calls)
  costDist.sort(
    (a, b) =>
      (a.average.list_equivalent_usd ?? Number.POSITIVE_INFINITY) -
        (b.average.list_equivalent_usd ?? Number.POSITIVE_INFINITY) || a.model.localeCompare(b.model),
  )

  return { status: "ok", speed, failureRate, costDist }
}

/** Name the population before any "no data" claim. */
function populationLine(entries: number, fleet: FleetFailureReport): string {
  return (
    `${entries} runs in this directory's log; ${fleet.callsRead} calls across ` +
    `${fleet.filesRead} of ${fleet.filesFound} fleet logs (last ${fleet.windowDays}d)`
  )
}

export async function runDiagnostics(): Promise<void> {
  const dualPro = await import("../lib/dual-pro")
  const entries = await dualPro.readAbProLog()
  // Speed and cost stay per-directory — they describe this machine's calls.
  // The failure rate does NOT: a model is dead or alive fleet-wide, and reading
  // one of 106 logs is what let two working models get retired (24546).
  const fleet = readFleetFailureReport()

  if (entries.length === 0 && fleet.callsRead === 0) {
    // Say what was searched. "No entries" from a reader that looked in one
    // place is the exact silence this bead exists to remove.
    console.error(
      `No ab-pro.jsonl entries found — ${populationLine(0, fleet)}. ` +
        `Run \`bun --no-env-file llm pro <question>\` to start collecting data.`,
    )
    if (isJsonMode()) {
      emitJson({ status: "empty", speed: [], failureRate: [], costDist: [], fleetFailureRate: [], population: fleet })
    }
    return
  }

  const report = buildDiagnostics(entries)

  if (isJsonMode()) {
    emitJson({
      status: report.status,
      speed: report.speed,
      failureRate: report.failureRate,
      costDist: report.costDist,
      fleetFailureRate: fleet.rows,
      population: fleet,
    })
    return
  }

  const fmtMs = (n: number) => `${(n / 1000).toFixed(1)}s`
  const fmtPct = (n: number) => `${(n * 100).toFixed(0)}%`

  console.error(`\nDiagnostics — ${populationLine(entries.length, fleet)}\n`)

  // ---- Speed ----
  console.error(`Speed (this directory, successful calls, \u2265${SPEED_MIN_CALLS} per model)`)
  if (report.speed.length === 0) {
    console.error(`  (no models meet the \u2265${SPEED_MIN_CALLS}-call threshold yet)`)
  } else {
    console.error(
      `  ${"Model".padEnd(34)} ${"Calls".padStart(6)} ${"Avg".padStart(8)} ${"P50".padStart(8)} ${"P95".padStart(8)}`,
    )
    console.error(`  ${"-".repeat(68)}`)
    for (const r of report.speed) {
      console.error(
        `  ${r.model.padEnd(34)} ${String(r.calls).padStart(6)} ${fmtMs(r.avgMs).padStart(8)} ${fmtMs(r.p50Ms).padStart(8)} ${fmtMs(r.p95Ms).padStart(8)}`,
      )
    }
  }
  console.error("")

  // ---- Failure rate, fleet-wide ----
  console.error(
    `Failure rate, FLEET-WIDE (warn: >${(FLEET_WARN_RATE * 100).toFixed(0)}% of a model's ` +
      `last ${fleet.recentCalls} calls, with \u2265${FLEET_WARN_MIN_CALLS} of them)`,
  )
  if (fleet.rows.length === 0) {
    console.error(`  (no calls in the last ${fleet.windowDays} days across ${fleet.filesFound} logs)`)
  } else {
    console.error(
      `  ${"Model".padEnd(34)} ${"Calls".padStart(6)} ${"Success".padStart(8)} ${"FailRate".padStart(9)} ${"".padStart(4)}`,
    )
    console.error(`  ${"-".repeat(64)}`)
    for (const r of fleet.rows) {
      const flag = r.warn ? " \u26a0" : ""
      console.error(
        `  ${r.model.padEnd(34)} ${String(r.calls).padStart(6)} ${String(r.successCalls).padStart(8)} ${fmtPct(r.failureRate).padStart(9)}${flag}`,
      )
    }
  }
  console.error("")

  // ---- Cost distribution ----
  console.error(`Cost distribution (this directory, successful calls, \u2265${COST_MIN_CALLS} per model)`)
  if (report.costDist.length === 0) {
    console.error(`  (no models meet the \u2265${COST_MIN_CALLS}-call threshold yet)`)
  } else {
    for (const r of report.costDist) {
      console.error(
        `  ${r.model} — ${r.calls} successful calls; charged known ${r.coverage.chargedKnown}/${r.calls}, list-equivalent known ${r.coverage.listEquivalentKnown}/${r.calls}`,
      )
      for (const [label, values] of [
        ["Avg", r.average],
        ["P50", r.p50],
        ["P95", r.p95],
        ["P99", r.p99],
      ] as const) {
        console.error(`    ${label}: ${formatCostColumns(values)}`)
      }
    }
  }
  console.error("")
}
