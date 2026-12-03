import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { outputHash } from './grade.mjs';

const output = new URL('./dist/', import.meta.url);
const scratch = await mkdtemp(join(tmpdir(), 'eval-demo-'));
let server;
try {
  // Seed the same case inputs for both runs. All outputs and telemetry are illustrative.
  const dataset = (await readFile(new URL('./cases.jsonl', import.meta.url), 'utf8'))
    .trim().split('\n').map(JSON.parse);
  const cases = ['simple', 'multiple', 'subtasks', 'tomorrow'].map(id => dataset.find(c => c.id === id));
  for (const [index, label] of ['baseline', 'candidate'].entries()) {
    const records = cases.map((example, caseIndex) => {
      const ids = Object.fromEntries(example.expected.map((task, taskIndex) =>
        [task.id, `12345678-1234-4234-8234-${String(taskIndex + 1).padStart(12, '0')}`]));
      const tasks = example.expected.map(task => ({
        uuid: ids[task.id],
        text: task.meaning,
        parent_item_uuid: ids[task.parentId] ?? null,
        scheduled_datetime_utc: task.scheduledDatetimeUtc,
      }));
      if (example.id === 'tomorrow' || (!index && example.id === 'subtasks')) {
        const task = tasks.at(-1);
        task.parent_item_uuid = null;
        task.scheduled_datetime_utc = null;
      }
      return {
        key: `${example.id}#1`, repeat: 1, case: example, tasks,
        rawContent: JSON.stringify({ tasks }),
        outputHash: outputHash(tasks),
        latencyMs: (index ? 430 : 690) + caseIndex * 35,
        usage: { prompt_tokens: (index ? 320 : 510) + caseIndex * 10, completion_tokens: 25 * tasks.length },
      };
    });
    const reviews = Object.fromEntries(records.map(record => [record.key, {
      outputHash: record.outputHash,
      semanticPass: true,
      matches: Object.fromEntries(record.case.expected.map((task, i) => [task.id, record.tasks[i].uuid])),
      notes: 'Illustrative review of task meaning. Scheduling and hierarchy are checked separately.',
    }]));
    await writeFile(join(scratch, `${label}.json`), JSON.stringify({
      label: `Illustrative ${label}`, createdAt: `2026-11-04T20:00:0${index}Z`,
      provider: 'openai', model: 'gpt-4o-mini', promptVersion: index ? 'task-extraction-v20' : 'task-extraction-v1',
      records, reviews,
    }));
  }

  process.env.EVAL_STUDIO_RESULTS = scratch;
  // Keep build-environment credential status out of the published model catalog.
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'MISTRAL_API_KEY', 'XAI_API_KEY']) {
    delete process.env[key];
  }
  const { createStudio } = await import('./server.mjs');
  server = await createStudio();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;

  async function snapshot(path) {
    const response = await fetch(origin + path);
    if (!response.ok) throw new Error(`Snapshot of ${path} failed: ${response.status}`);
    const target = new URL(`.${path}.json`, output);
    await mkdir(new URL('./', target), { recursive: true });
    const data = await response.json();
    await writeFile(target, JSON.stringify(data));
    return data;
  }

  await rm(output, { recursive: true, force: true });
  await cp(new URL('./web/', import.meta.url), output, { recursive: true });
  await cp(new URL('./metrics.mjs', import.meta.url), new URL('metrics.mjs', output));
  const index = new URL('index.html', output);
  const html = await readFile(index, 'utf8');
  await writeFile(index, html.replace('<body>', '<body data-demo>').replace('DOOTOO / LOCAL LAB', 'DOOTOO / DEMO'));

  const [runs] = await Promise.all([
    snapshot('/api/runs'), snapshot('/api/config'), snapshot('/api/models'),
    snapshot('/api/prompts'), snapshot('/api/error-analysis'),
  ]);
  await Promise.all(runs.flatMap(({ id }) => [snapshot(`/api/runs/${id}`), snapshot(`/api/runs/${id}/analysis`)]));
} finally {
  if (server?.listening) await new Promise(resolve => server.close(resolve));
  await rm(scratch, { recursive: true, force: true });
}
