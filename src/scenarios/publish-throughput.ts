// ============================================================================
// Scenario: Publish Throughput
// ============================================================================
// Measures how many messages each library can publish per second using its
// optimal bulk publishing mechanism:
//   RunMQ:  tight loop of sync publish() — amqplib batches into TCP writes
//   BullMQ: addBulk() — single Redis pipeline per batch
//
// Both libraries use their recommended high-throughput publishing pattern.
// Messages are published in batches of 500.
//
// CONFIG:
//   RunMQ:  loop of publish(), default durable exchange
//   BullMQ: addBulk() in batches of 500, removeOnComplete: true
//   Both:   100-byte JSON payload, 100-message warmup, GC before each run
// ============================================================================

import type { QueueAdapter, ScenarioResult, MetricGroup } from '../types.js';
import { generatePayload, forceGC, sleep, isLibEnabled } from '../types.js';

const TOTAL_MESSAGES = 1_000_000;
const BATCH_SIZE = 500;
const WARMUP = 100;
const TOPIC = 'bench-publish';

async function runFor(adapter: QueueAdapter): Promise<number> {
  await adapter.purge(TOPIC);

  // Warmup
  const warmupMsgs = Array.from({ length: WARMUP }, () => generatePayload(100));
  await adapter.publishBatch(TOPIC, warmupMsgs);
  await sleep(500);
  forceGC();

  // Timed run — generate per-batch to avoid OOM at 1M messages
  const start = performance.now();
  for (let i = 0; i < TOTAL_MESSAGES; i += BATCH_SIZE) {
    const batch = Array.from({ length: Math.min(BATCH_SIZE, TOTAL_MESSAGES - i) }, () => generatePayload(100));
    await adapter.publishBatch(TOPIC, batch);
  }
  const elapsed = performance.now() - start;

  await adapter.purge(TOPIC);
  return (TOTAL_MESSAGES / elapsed) * 1000;
}

export async function run(
  runmq: QueueAdapter,
  bullmq: QueueAdapter,
): Promise<ScenarioResult> {
  const metric: MetricGroup = {};

  if (isLibEnabled('runmq')) {
    forceGC();
    await sleep(1000);
    console.log('  [publish-throughput] Running RunMQ...');
    metric.runmq = { value: Math.round(await runFor(runmq)), unit: 'msg/s' };
  }

  if (isLibEnabled('bullmq')) {
    forceGC();
    await sleep(1000);
    console.log('  [publish-throughput] Running BullMQ...');
    metric.bullmq = { value: Math.round(await runFor(bullmq)), unit: 'msg/s' };
  }

  return {
    scenario: 'Publish Throughput',
    description: 'Messages published per second using each library\'s optimal bulk pattern. RunMQ: loop of sync publish() with TCP batching. BullMQ: addBulk() with Redis pipelines.',
    metrics: {
      'Messages/sec': metric,
    },
  };
}
