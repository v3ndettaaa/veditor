import { appendFileSync, existsSync, globSync, readFileSync, writeFileSync } from 'node:fs';

const read = path => JSON.parse(readFileSync(path, 'utf8'));
const baseline = process.argv[2];
const previous = baseline && existsSync(baseline) ? read(baseline) : {};
const reports = globSync('test-results/**/metrics.json').map(read);
if (!reports.length) throw new Error('No benchmark samples found. Run npm run test:perf first.');

const summary = {};
const lines = ['## PDF performance', 'Medians from the desktop bundle in Chromium. Heap excludes native and GPU memory.', ''];
for (const [name, runs] of Object.entries(Object.groupBy(reports, r => r.name))) {
  const { pages, browser, metrics } = runs[0];
  const old = previous[name];
  const comparable = old?.browser === browser && old.pages === pages;
  const medians = {};
  lines.push('### ' + pages + '-page ' + name + ' PDF · Chromium ' + browser + ' · ' + runs.length + ' runs',
    '| Action | Duration (ms) | p95 frame gap (ms) | Max gap (ms) | JS heap peak (MiB) | Zoom exits |',
    '| --- | ---: | ---: | ---: | ---: | ---: |');
  for (const [action, values] of Object.entries(metrics)) {
    const row = medians[action] = {};
    for (const key of Object.keys(values)) {
      const samples = runs.map(run => run.metrics[action][key]).sort((a, b) => a - b);
      const middle = Math.floor(samples.length / 2);
      const value = row[key] = (samples[middle] + samples[samples.length - 1 - middle]) / 2;
      const before = comparable && old.metrics[action]?.[key];
      // Ignore small absolute differences on shared runners.
      const margin = { elapsedMs: 150, p95FrameGapMs: 16, maxFrameGapMs: 100, peakJsHeapMiB: 32, previewExits: 2 }[key];
      if (typeof before === 'number' && value > before * 1.3 && value - before > margin) {
        const message = [name, action, key, before, '→', value].join(' ');
        console.log('::warning::' + message);
      }
    }
    lines.push('| ' + [action, row.elapsedMs, row.p95FrameGapMs, row.maxFrameGapMs, row.peakJsHeapMiB, row.previewExits ?? '—'].join(' | ') + ' |');
  }
  lines.push('', comparable ? 'Compared with previous results.' : 'No matching baseline available.', '');
  summary[name] = { browser, pages, runs: runs.length, metrics: medians };
}
writeFileSync('test-results/summary.json', JSON.stringify(summary, null, 2));
console.log(lines.join('\n'));
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join('\n'));
