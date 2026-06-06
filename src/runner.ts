// ============================================================================
// Benchmark Runner — Orchestrator
// ============================================================================
// Runs each scenario multiple times, computes mean ± stddev, and generates
// an HTML report. The first run is discarded as warmup.
//
// Run with: node --expose-gc dist/runner.js [options]
//
// Options (CLI flags or env vars):
//   --scenarios=<list>   SCENARIOS=<list>   comma-separated keys; default: all
//                        keys: publish, consume, e2e, concurrent, sizes, reliability
//   --runs=<n>           RUNS=<n>           runs per scenario (default 3)
//   --libs=<list>        LIBS=<list>        which contenders to run; default both
//                        keys: runmq, bullmq. Use --libs=runmq to benchmark
//                        RunMQ alone (fast before/after of RunMQ-only changes).
//   --out=<label>        OUT=<label>        write results-<label>.json /
//                        report-<label>.html instead of results.json/report.html
//   --compare=<ref>      COMPARE=<ref>      after running, print a delta table vs a
//                        baseline. <ref> is a label (loads results-<ref>.json) or a
//                        path to a results JSON.
//   --list                                  list scenarios and exit
//
// Examples:
//   node --expose-gc dist/runner.js --scenarios=e2e,publish --runs=5
//   SCENARIOS=publish RUNS=10 node --expose-gc dist/runner.js
//   LIBS=runmq OUT=before node --expose-gc dist/runner.js          # baseline
//   LIBS=runmq OUT=after COMPARE=before node --expose-gc dist/runner.js
// ============================================================================

import { readFileSync } from 'node:fs';
import { join, isAbsolute, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RunMQAdapter } from './adapters/runmq.js';
import { BullMQAdapter } from './adapters/bullmq.js';
import { getConfig, sleep, forceGC, mean, stddev, selectedLibs } from './types.js';
import type { ScenarioResult, MetricGroup } from './types.js';
import { generateReport } from './report.js';

const RESULTS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'results');

import * as publishThroughput from './scenarios/publish-throughput.js';
import * as consumeThroughput from './scenarios/consume-throughput.js';
import * as e2eLatency from './scenarios/e2e-latency.js';
import * as concurrentConsumers from './scenarios/concurrent-consumers.js';
import * as messageSizes from './scenarios/message-sizes.js';
import * as reliability from './scenarios/reliability.js';

const WARMUP_RUNS = 0;

type ScenarioDef = { key: string; name: string; fn: (cfg: ReturnType<typeof getConfig>, runmq: RunMQAdapter, bullmq: BullMQAdapter) => Promise<ScenarioResult> };

const ALL_SCENARIOS: ScenarioDef[] = [
  { key: 'publish',     name: 'Publish Throughput',    fn: (_c, r, b) => publishThroughput.run(r, b) },
  { key: 'consume',     name: 'Consume Throughput',    fn: (_c, r, b) => consumeThroughput.run(r, b) },
  { key: 'e2e',         name: 'End-to-End Latency',    fn: (_c, r, b) => e2eLatency.run(r, b) },
  { key: 'concurrent',  name: 'Concurrent Consumers',  fn: (_c, r, b) => concurrentConsumers.run(r, b) },
  { key: 'sizes',       name: 'Message Sizes',         fn: (_c, r, b) => messageSizes.run(r, b) },
  { key: 'reliability', name: 'Reliability Overhead',  fn: (c, r, b) => reliability.run(r, b, c) },
];

function parseArgs(argv: string[]): { scenarios?: string; runs?: string; libs?: string; out?: string; compare?: string; list?: boolean } {
  const out: { scenarios?: string; runs?: string; libs?: string; out?: string; compare?: string; list?: boolean } = {};
  for (const arg of argv) {
    if (arg === '--list') out.list = true;
    else if (arg.startsWith('--scenarios=')) out.scenarios = arg.slice('--scenarios='.length);
    else if (arg.startsWith('--scenario=')) out.scenarios = arg.slice('--scenario='.length);
    else if (arg.startsWith('--runs=')) out.runs = arg.slice('--runs='.length);
    else if (arg.startsWith('--libs=')) out.libs = arg.slice('--libs='.length);
    else if (arg.startsWith('--lib=')) out.libs = arg.slice('--lib='.length);
    else if (arg.startsWith('--out=')) out.out = arg.slice('--out='.length);
    else if (arg.startsWith('--compare=')) out.compare = arg.slice('--compare='.length);
  }
  return out;
}

function selectScenarios(spec: string | undefined): ScenarioDef[] {
  if (!spec || spec.trim() === '' || spec.trim().toLowerCase() === 'all') return ALL_SCENARIOS;
  const keys = spec.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
  const selected: ScenarioDef[] = [];
  for (const k of keys) {
    const found = ALL_SCENARIOS.find(s => s.key === k);
    if (!found) {
      console.error(`Unknown scenario: "${k}". Valid keys: ${ALL_SCENARIOS.map(s => s.key).join(', ')}`);
      process.exit(2);
      throw new Error('unreachable');
    }
    selected.push(found);
  }
  return selected;
}

function aggregateResults(runs: ScenarioResult[]): ScenarioResult {
  const measured = runs.slice(WARMUP_RUNS);
  const metrics: Record<string, MetricGroup> = {};
  const metricNames = Object.keys(measured[0].metrics);

  for (const name of metricNames) {
    const group: MetricGroup = {};
    for (const lib of ['runmq', 'bullmq'] as const) {
      // Only aggregate a library if it's present in every measured run.
      if (!measured.every(r => r.metrics[name]?.[lib] !== undefined)) continue;
      const values = measured.map(r => r.metrics[name][lib]!.value);
      group[lib] = {
        value: parseFloat(mean(values).toFixed(2)),
        unit: measured[0].metrics[name][lib]!.unit,
        stddev: parseFloat(stddev(values).toFixed(2)),
      };
    }
    metrics[name] = group;
  }

  return {
    scenario: runs[0].scenario,
    description: `${runs[0].description} (mean of ${measured.length} runs)`,
    metrics,
  };
}

// Format a metric group for console output, printing only the libraries present.
function formatGroup(group: MetricGroup, withStddev: boolean): string {
  const parts: string[] = [];
  for (const lib of ['runmq', 'bullmq'] as const) {
    const m = group[lib];
    if (!m) continue;
    const label = lib === 'runmq' ? 'RunMQ' : 'BullMQ';
    const sd = withStddev && m.stddev !== undefined ? ` ±${m.stddev}` : '';
    parts.push(`${label}=${m.value.toLocaleString()}${sd} ${m.unit}`);
  }
  return parts.join('  ') || '(no libs run)';
}

// Resolve a --compare reference to a results JSON path. A bare label maps to
// results-<label>.json in the results dir; anything ending in .json (or an
// absolute path) is used directly.
function resolveBaselinePath(ref: string): string {
  if (ref.endsWith('.json')) return isAbsolute(ref) ? ref : join(RESULTS_DIR, ref);
  return join(RESULTS_DIR, `results-${ref}.json`);
}

// Print a before/after delta table comparing current results to a baseline.
function printComparison(ref: string, current: ScenarioResult[]): void {
  const path = resolveBaselinePath(ref);
  let baseline: ScenarioResult[];
  try {
    baseline = JSON.parse(readFileSync(path, 'utf-8')) as ScenarioResult[];
  } catch (err) {
    console.log('');
    console.log(`Comparison skipped — could not read baseline at ${path}: ${(err as Error).message}`);
    return;
  }

  const baseByScenario = new Map(baseline.map(s => [s.scenario, s]));
  const lowerBetter = (scenario: string, metric: string) => scenario.includes('Latency') || metric.includes('Latency');

  console.log('');
  console.log(`=== Before/After vs ${ref} ===`);
  const header = `${'Scenario / Metric'.padEnd(40)} ${'Lib'.padEnd(7)} ${'Before'.padStart(12)} ${'After'.padStart(12)} ${'Δ'.padStart(10)}`;
  console.log(header);
  console.log('-'.repeat(header.length));

  for (const cur of current) {
    const base = baseByScenario.get(cur.scenario);
    if (!base) continue;
    for (const [metric, group] of Object.entries(cur.metrics)) {
      const baseGroup = base.metrics[metric];
      if (!baseGroup) continue;
      for (const lib of ['runmq', 'bullmq'] as const) {
        const a = group[lib];
        const b = baseGroup[lib];
        if (!a || !b) continue;
        const delta = b.value === 0 ? 0 : ((a.value - b.value) / b.value) * 100;
        // For latency, lower is better — flip the sign so "+" always means improvement.
        const improvement = lowerBetter(cur.scenario, metric) ? -delta : delta;
        const sign = improvement >= 0 ? '+' : '';
        const tag = `${cur.scenario} / ${metric}`;
        console.log(
          `${tag.slice(0, 40).padEnd(40)} ${(lib === 'runmq' ? 'RunMQ' : 'BullMQ').padEnd(7)} ` +
          `${b.value.toLocaleString().padStart(12)} ${a.value.toLocaleString().padStart(12)} ${`${sign}${improvement.toFixed(1)}%`.padStart(10)}`,
        );
      }
    }
  }
  console.log('(Δ is the change from before→after; positive = improvement, sign-adjusted for latency.)');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.list) {
    console.log('Available scenarios:');
    for (const s of ALL_SCENARIOS) console.log(`  ${s.key.padEnd(12)} ${s.name}`);
    return;
  }

  const scenarios = selectScenarios(args.scenarios ?? process.env.SCENARIOS);
  const runsRaw = args.runs ?? process.env.RUNS;
  const totalRuns = runsRaw ? Math.max(1, parseInt(runsRaw, 10)) : 3;
  if (runsRaw && Number.isNaN(parseInt(runsRaw, 10))) {
    console.error(`Invalid --runs value: "${runsRaw}"`);
    process.exit(2);
  }

  // Resolve the --libs flag into the env so every scenario reads the same
  // selection via selectedLibs()/isLibEnabled().
  if (args.libs !== undefined) process.env.LIBS = args.libs;
  const libs = selectedLibs();
  const outLabel = (args.out ?? process.env.OUT ?? '').trim();
  const compareRef = (args.compare ?? process.env.COMPARE ?? '').trim();

  const config = getConfig();
  console.log('');
  console.log('╔══════════════════════════════════════════╗');
  console.log('║     RunMQ vs BullMQ Benchmark Suite      ║');
  console.log('╚══════════════════════════════════════════╝');
  console.log('');
  console.log(`RabbitMQ:  ${config.rabbitmqUrl}`);
  console.log(`Redis:     ${config.redisHost}:${config.redisPort}`);
  console.log(`GC:        ${global.gc ? 'enabled (--expose-gc)' : 'DISABLED — results may be less accurate'}`);
  console.log(`Runs:      ${totalRuns} per scenario`);
  console.log(`Libs:      ${libs.join(', ')}`);
  console.log(`Scenarios: ${scenarios.map(s => s.key).join(', ')}`);
  if (outLabel) console.log(`Output:    results-${outLabel}.json / report-${outLabel}.html`);
  if (compareRef) console.log(`Compare:   vs ${compareRef}`);
  console.log('');

  const runmq = new RunMQAdapter(config.rabbitmqUrl);
  const bullmq = new BullMQAdapter(config.redisHost, config.redisPort);

  // Only connect the adapters we're actually going to exercise, so a RunMQ-only
  // run doesn't require Redis to be reachable (and vice versa).
  if (libs.includes('runmq')) await runmq.setup();
  if (libs.includes('bullmq')) await bullmq.setup();

  const results: ScenarioResult[] = [];

  for (let i = 0; i < scenarios.length; i++) {
    const s = scenarios[i];
    const runResults: ScenarioResult[] = [];

    for (let r = 0; r < totalRuns; r++) {
      console.log(`[${i + 1}/${scenarios.length}] ${s.name} — run ${r + 1}/${totalRuns}`);
      try {
        const result = await s.fn(config, runmq, bullmq);
        runResults.push(result);

        for (const [metric, group] of Object.entries(result.metrics)) {
          console.log(`    ${metric}: ${formatGroup(group, false)}`);
        }
      } catch (err) {
        console.error(`  ERROR in ${s.name} run ${r + 1}:`, err);
      }

      forceGC();
      await sleep(2000);
    }

    if (runResults.length > WARMUP_RUNS) {
      const aggregated = aggregateResults(runResults);
      results.push(aggregated);

      console.log(`  === ${s.name} AVERAGE ===`);
      for (const [metric, group] of Object.entries(aggregated.metrics)) {
        console.log(`    ${metric}: ${formatGroup(group, true)}`);
      }
    }

    console.log('');
  }

  // Teardown
  if (libs.includes('runmq')) { try { await runmq.teardown(); } catch { /* ignore */ } }
  if (libs.includes('bullmq')) { try { await bullmq.teardown(); } catch { /* ignore */ } }

  // Generate report
  console.log('Generating HTML report...');
  const reportPath = generateReport(results, outLabel);
  console.log(`Report saved to: ${reportPath}`);

  // Optional before/after comparison against a saved baseline.
  if (compareRef) printComparison(compareRef, results);

  console.log('Done!');
}

main().catch((err) => {
  console.error('Benchmark failed:', err);
  process.exit(1);
});
