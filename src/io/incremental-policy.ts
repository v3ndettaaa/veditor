/**
 * Safety and efficiency policy for ISO 32000-1 incremental PDF updates.
 *
 * Balances fast incremental appends against unbounded file growth, deep `/Prev`
 * cross-reference chains, and stranded legacy uncompressed annotation blobs.
 */

/** Maximum `/Prev` cross-reference sections permitted when reading a PDF. */
export const MAX_XREF_CHAIN_DEPTH = 1024;

/** Maximum stacked incremental revisions before compacting via full rewrite. */
export const MAX_INCREMENTAL_REVISIONS = 256;

/** Minimum absolute cumulative growth floor before ratio-based compaction (2 MiB). */
export const MIN_INCREMENTAL_GROWTH_FLOOR_BYTES = 2 * 1024 * 1024;

/** Maximum cumulative incremental growth as a fraction of the base PDF size (50%). */
export const MAX_INCREMENTAL_GROWTH_RATIO = 0.5;

/** Hard ceiling on cumulative incremental growth regardless of base PDF size (16 MiB). */
export const MAX_INCREMENTAL_GROWTH_CEILING_BYTES = 16 * 1024 * 1024;

/** Legacy uncompressed hex payload thresholds for one-time compaction on rewrite. */
export const LEGACY_REWRITE_MIN_REPLACED_BYTES = 1 * 1024 * 1024;
export const LEGACY_REWRITE_ALWAYS_REPLACED_BYTES = 4 * 1024 * 1024;
export const LEGACY_REWRITE_MAX_PDF_BYTES = 100 * 1024 * 1024;
export const LEGACY_REWRITE_MIN_FRACTION = 0.25;

export interface IncrementalGrowthMetrics {
  /** Byte size of the initial base revision (revision 0). */
  baseBytes: number;
  /** Total current PDF size before appending `deltaBytes`. */
  currentTotalBytes: number;
  /** Cumulative bytes already appended across prior incremental revisions. */
  priorIncrementalBytes: number;
  /** Number of incremental revisions already stacked on top of revision 0. */
  incrementalRevisions: number;
  /** Byte length of the new delta about to be appended. */
  deltaBytes: number;
  /** Bytes of legacy uncompressed VEditorData hex strings replaced or deleted by this save. */
  replacedLegacyHexBytes: number;
  /** Optional override for the incremental revision limit. */
  maxIncrementalRevisions?: number;
  /** Optional override for the cumulative incremental byte growth cap. */
  maxIncrementalGrowthBytes?: number;
}

export type IncrementalFallbackReason =
  | 'revision-limit'
  | 'cumulative-growth'
  | 'legacy-bloat-reclaim';

export interface IncrementalFallbackDecision {
  fallback: boolean;
  reason?: IncrementalFallbackReason;
  growthCapBytes: number;
  projectedIncrementalBytes: number;
  projectedRevisions: number;
}

/**
 * Computes the cumulative incremental growth cap for a given base PDF size.
 * Clamped between 2 MiB (so tiny PDFs are not penalized for normal annotation deltas)
 * and 16 MiB (so huge scanned books do not accumulate excessive orphan tails).
 */
export function computeIncrementalGrowthCapBytes(baseBytes: number): number {
  const safeBase = Number.isFinite(baseBytes) && baseBytes > 0 ? baseBytes : 0;
  return Math.min(
    MAX_INCREMENTAL_GROWTH_CEILING_BYTES,
    Math.max(
      MIN_INCREMENTAL_GROWTH_FLOOR_BYTES,
      Math.floor(safeBase * MAX_INCREMENTAL_GROWTH_RATIO)
    )
  );
}

/**
 * Decides whether an incremental update should proceed or safely fall back to
 * a full document serialization (which compacts the xref chain and lets full
 * serialization drop orphaned objects).
 */
export function shouldFallbackToFullRewrite(
  metrics: IncrementalGrowthMetrics
): IncrementalFallbackDecision {
  const growthCapBytes =
    metrics.maxIncrementalGrowthBytes !== undefined &&
    Number.isFinite(metrics.maxIncrementalGrowthBytes) &&
    metrics.maxIncrementalGrowthBytes > 0
      ? metrics.maxIncrementalGrowthBytes
      : computeIncrementalGrowthCapBytes(metrics.baseBytes);

  const projectedIncrementalBytes = Math.max(0, metrics.priorIncrementalBytes) + Math.max(0, metrics.deltaBytes);
  const projectedRevisions = Math.max(0, metrics.incrementalRevisions) + (metrics.deltaBytes > 0 ? 1 : 0);

  // Never force a full rewrite for a no-op save.
  if (metrics.deltaBytes <= 0) {
    return {
      fallback: false,
      growthCapBytes,
      projectedIncrementalBytes,
      projectedRevisions,
    };
  }

  const revLimit =
    metrics.maxIncrementalRevisions !== undefined &&
    Number.isFinite(metrics.maxIncrementalRevisions) &&
    metrics.maxIncrementalRevisions > 0
      ? Math.floor(metrics.maxIncrementalRevisions)
      : MAX_INCREMENTAL_REVISIONS;

  if (projectedRevisions > revLimit) {
    return {
      fallback: true,
      reason: 'revision-limit',
      growthCapBytes,
      projectedIncrementalBytes,
      projectedRevisions,
    };
  }

  // Cap cumulative growth once prior incremental history exists so dead objects
  // in stacked revisions are periodically reclaimed via full rewrite.
  if (metrics.incrementalRevisions > 0 && projectedIncrementalBytes > growthCapBytes) {
    return {
      fallback: true,
      reason: 'cumulative-growth',
      growthCapBytes,
      projectedIncrementalBytes,
      projectedRevisions,
    };
  }

  // When editing or deleting a large legacy uncompressed hex note in a reasonably
  // sized PDF, perform a one-time full rewrite to reclaim the dead hex payload.
  if (
    metrics.replacedLegacyHexBytes >= LEGACY_REWRITE_MIN_REPLACED_BYTES &&
    metrics.currentTotalBytes <= LEGACY_REWRITE_MAX_PDF_BYTES &&
    (metrics.replacedLegacyHexBytes >= LEGACY_REWRITE_ALWAYS_REPLACED_BYTES ||
      metrics.replacedLegacyHexBytes >= metrics.currentTotalBytes * LEGACY_REWRITE_MIN_FRACTION)
  ) {
    return {
      fallback: true,
      reason: 'legacy-bloat-reclaim',
      growthCapBytes,
      projectedIncrementalBytes,
      projectedRevisions,
    };
  }

  return {
    fallback: false,
    growthCapBytes,
    projectedIncrementalBytes,
    projectedRevisions,
  };
}
