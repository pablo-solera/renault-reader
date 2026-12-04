import { RequestAbortedError, sleepWithSignal } from "@pablosla/core-reader/shared/retry";
import { UnavailableError, UpstreamError } from "@pablosla/core-reader/domain/errors";
import { isTransientNetworkError } from "@pablosla/core-reader/application/job-lifecycle";
import type { RenaultApi } from "../ports/renault-api.js";
import { isHistoryDownloadable, type Json } from "../../domain/renault-query.js";

export type HistoryWait = {
  pollIntervalMs: number;
  timeoutMs: number;
  signal?: AbortSignal;
  onStage(stage: string, details?: { remoteRequestId?: string; fileName?: string }): Promise<void>;
  warn?(event: string, data?: Record<string, unknown>): void;
};

const stopIfAborted = (signal?: AbortSignal) => { if (signal?.aborted) throw new RequestAbortedError(); };

/** A History row of this export. An id match is exact (compared as text, ASMDOR may send it as a number); the label match is only for exports that were already available, whose id is unknown. */
function findHistoryRow(rows: Json[], remoteRequestId: string, fileName: string, queryCode: string): Json | undefined {
  const byId = rows.find(candidate => String(candidate.requestedQueryId) === remoteRequestId && candidate.fileName === fileName);
  if (byId || remoteRequestId !== "available") return byId;
  return rows.find(candidate => candidate.queryLabel?.startsWith(`${queryCode} `) && candidate.fileName === fileName);
}

const historyRows = (response: Json): Json[] => Array.isArray(response.responseData) ? response.responseData : [];

/** A poll that fails for a transient reason (network, gateway) is tried again at the next tick; the wait can last hours and one blip must not throw it away. */
const isTransientPollFailure = (error: unknown) => isTransientNetworkError(error) || (error instanceof UpstreamError && isTransientNetworkError((error as { cause?: unknown }).cause)) || (error as { status?: unknown })?.status === 502 || (error as { status?: unknown })?.status === 503 || (error as { status?: unknown })?.status === 504;

export async function waitForHistory(api: RenaultApi, remoteRequestId: string, fileName: string, queryCode: string, dependencies: HistoryWait): Promise<Json> {
  const deadline = Date.now() + dependencies.timeoutMs;
  while (Date.now() < deadline) {
    stopIfAborted(dependencies.signal);
    try {
      const row = findHistoryRow(historyRows(await api.history()), remoteRequestId, fileName, queryCode);
      if (row && isHistoryDownloadable(row)) return row;
    } catch (error) {
      if (error instanceof RequestAbortedError || !isTransientPollFailure(error)) throw error;
      dependencies.warn?.("history_poll_failed", { remoteRequestId, error: error instanceof Error ? error.message : String(error) });
    }
    // Progress is informative: a failing state write must not end a wait that may have lasted hours.
    await dependencies.onStage("waiting_for_renault", { remoteRequestId }).catch(() => undefined);
    await sleepWithSignal(dependencies.pollIntervalMs, dependencies.signal);
  }
  throw new UnavailableError("Timed out waiting for Renault History", { remoteRequestId, fileName });
}

/** Whether History already knows an export launched by an earlier run: if it does, that run's wait is continued instead of launching a second export. */
export async function knownRemoteExport(api: RenaultApi, remoteRequestId: string, fileName: string, queryCode: string): Promise<boolean> {
  try { return findHistoryRow(historyRows(await api.history()), remoteRequestId, fileName, queryCode) !== undefined; }
  catch { return false; }
}

