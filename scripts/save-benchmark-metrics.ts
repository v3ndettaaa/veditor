// Keep the report numeric and flat so every field can be aggregated per case.
// Native measurements are nested inside the corresponding renderer phases.
export function saveMetrics(line: string | undefined, copy: boolean, incremental: boolean) {
  if (!line) throw new Error('Missing save profile');
  const { ok, operation, existing, phasesMs, native, payloadBytes, totalMs } = JSON.parse(line);
  if (!ok || operation !== (copy ? 'saveAs' : 'save') || typeof existing !== 'boolean' ||
      !phasesMs || !native || !Number.isSafeInteger(payloadBytes) || payloadBytes <= 0) {
    throw new Error('Invalid save profile');
  }
  const metrics: Record<string, number> = {
    payloadBytes, profileMs: totalMs,
    prepareMs: phasesMs.prepare,
    ...(copy ? { destinationMs: phasesMs.destination } : {}),
    ...(incremental
      ? { deltaMs: phasesMs.delta, beginMs: phasesMs.incrementalBegin, seedMs: native.seedMs }
      : { exportMs: phasesMs.export, beforeWriteMs: phasesMs.beforeWrite, beginMs: phasesMs.begin }),
    streamMs: phasesMs.stream, writeAndHashMs: native.writeAndHashMs,
    commitMs: phasesMs.commit, syncMs: native.syncMs,
    ...(existing ? { backupAndVerifyMs: native.backupAndVerifyMs } : {}),
    ...(native.overlapped === true ? { overlapped: 1 } : {}),
    publishMs: native.publishMs, finishMs: phasesMs.finish
  };
  for (const [name, value] of Object.entries(metrics)) {
    if (!Number.isFinite(value) || value < 0) throw new Error('Invalid save metric ' + name);
  }
  return metrics;
}
