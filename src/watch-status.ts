export interface WatchedSource {
  id: string;
  /** USPS code when this endpoint belongs to one state or territory. */
  state?: string;
}

export interface WatchVerdict {
  status: "succeeded" | "degraded" | "failed";
  /** States or territories whose every site failed. */
  darkStates: string[];
}

/**
 * Yellow only when every site for a state or territory failed.
 * One or two sites down, while another site for that place responded, stays green.
 * OpenFEMA being down is a failed watch, because the federal record itself is missing.
 */
export function watchVerdict(sources: WatchedSource[], failedIds: Iterable<string>): WatchVerdict {
  const failed = new Set(failedIds);
  if ([...failed].some((id) => id.startsWith("openfema"))) {
    return { status: "failed", darkStates: [] };
  }

  const byState = new Map<string, { total: number; down: number }>();
  for (const source of sources) {
    if (!source.state) continue;
    const bucket = byState.get(source.state) ?? { total: 0, down: 0 };
    bucket.total += 1;
    if (failed.has(source.id)) bucket.down += 1;
    byState.set(source.state, bucket);
  }

  const darkStates = [...byState.entries()]
    .filter(([, bucket]) => bucket.total > 0 && bucket.down === bucket.total)
    .map(([state]) => state)
    .sort();

  return { status: darkStates.length > 0 ? "degraded" : "succeeded", darkStates };
}
