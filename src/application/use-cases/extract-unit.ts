import { ConflictError, NotAvailableError, UnavailableError, UpstreamError } from "@pablosla/core-reader/domain/errors";
import { isTransientNetworkError } from "@pablosla/core-reader/application/job-lifecycle";
import { RequestAbortedError, sleepWithSignal } from "@pablosla/core-reader/shared/retry";
import { Readable } from "node:stream";
import { manifestFileName, readExtractionManifest } from "@pablosla/core-reader/contract/manifest";
import type { RenaultApi } from "../ports/renault-api.js";
import type { ArtifactStore } from "../ports/artifact-store.js";
import { buildExportPayload, buildFileName, downloadPath, isHistoryDownloadable, type Json } from "../../domain/renault-query.js";
import { buildUnitManifest } from "../../domain/manifest.js";
import { normalizeContentType } from "../../domain/normalize.js";
import type { RequestInput, UnitSummary } from "../../domain/request.js";
import { discoverExport } from "./discover-export.js";

export type ExtractUnitContext = {
  requestId: string;
  input: RequestInput;
  unit: UnitSummary;
  /** Families derived from REF04 and REF05, once known; recorded in the manifest of the units that depend on them. */
  families?: string[];
};

export type ExtractUnitDependencies = {
  api: RenaultApi;
  store: ArtifactStore;
  pollIntervalMs: number;
  timeoutMs: number;
  /** Cancellation and shutdown: stops new Renault requests and interrupts the waits. */
  signal?: AbortSignal;
  onStage(stage: string, details?: { remoteRequestId?: string; fileName?: string }): Promise<void>;
  now?: () => Date;
  /** Called instead of `console` when a poll fails and is tried again. */
  warn?(event: string, data?: Record<string, unknown>): void;
};

export type ExtractUnitResult = { fileName: string; reused: boolean; remoteStatus: string };

const safeFileName = (fileName: string) => fileName.replace(/[\\/]/g, "_").replace(/^\.+/, "_");

function stopIfAborted(signal?: AbortSignal) {
  if (signal?.aborted) throw new RequestAbortedError();
}

/** A History row of this export. An id match is exact (compared as text, ASMDOR may send it as a number); the label match is only for exports that were already available, whose id is unknown. */
function findHistoryRow(rows: Json[], remoteRequestId: string, fileName: string, queryCode: string): Json | undefined {
  const byId = rows.find(candidate => String(candidate.requestedQueryId) === remoteRequestId && candidate.fileName === fileName);
  if (byId || remoteRequestId !== "available") return byId;
  return rows.find(candidate => candidate.queryLabel?.startsWith(`${queryCode} `) && candidate.fileName === fileName);
}

const historyRows = (response: Json): Json[] => Array.isArray(response.responseData) ? response.responseData : [];

/** A poll that fails for a transient reason (network, gateway) is tried again at the next tick; the wait can last hours and one blip must not throw it away. */
const isTransientPollFailure = (error: unknown) => isTransientNetworkError(error) || (error instanceof UpstreamError && isTransientNetworkError((error as { cause?: unknown }).cause)) || (error as { status?: unknown })?.status === 502 || (error as { status?: unknown })?.status === 503 || (error as { status?: unknown })?.status === 504;

async function waitForHistory(api: RenaultApi, remoteRequestId: string, fileName: string, queryCode: string, dependencies: ExtractUnitDependencies): Promise<Json> {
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
async function knownRemoteExport(api: RenaultApi, remoteRequestId: string, fileName: string, queryCode: string): Promise<boolean> {
  try { return findHistoryRow(historyRows(await api.history()), remoteRequestId, fileName, queryCode) !== undefined; }
  catch { return false; }
}

/** The settings a stored unit was extracted with must be the ones requested: the same folder holds one export, not one per setting. */
function assertSameSettings(input: RequestInput, unit: UnitSummary, details: Record<string, unknown>) {
  const differences: Record<string, { stored: unknown; requested: unknown }> = {};
  const compare = (field: string, requested: unknown) => {
    if (requested === undefined || details[field] === undefined) return;
    if (JSON.stringify(details[field]) !== JSON.stringify(requested)) differences[field] = { stored: details[field], requested };
  };
  compare("range", input.range);
  compare("format", input.format);
  compare("language", input.language);
  if (input.resource === "labours") compare("publishedAfter", input.publishedAfter);
  if (input.resource === "parts") compare("modelIds", input.modelIds);
  if (Object.keys(differences).length) {
    throw new ConflictError(`${unit.unit} is already stored for this folder and date with other settings (${Object.keys(differences).join(", ")}); request the same settings or another date`, { unit: unit.unit, differences });
  }
}

/** REF04 and REF05 are read by the reader itself, so they must be JSON whatever the account's first format is. */
const READ_BY_READER = new Set(["REF04", "REF05"]);
const preferredFormat = (requested: string | undefined, formats: string[], queryCode: string) => {
  if (requested) return requested;
  if (READ_BY_READER.has(queryCode)) return formats.find(format => format.toLowerCase() === "json") ?? formats[0];
  return formats[0];
};

/**
 * Extracts one Renault export and stores it raw: ASMDOR status check, launch, History polling, presigned URL, download,
 * upload of the archive exactly as received, and the manifest written last. A unit whose manifest already exists is reused untouched.
 */
export async function extractUnit(context: ExtractUnitContext, dependencies: ExtractUnitDependencies): Promise<ExtractUnitResult> {
  const { requestId, input, unit } = context;
  const { api, store } = dependencies;
  const now = dependencies.now ?? (() => new Date());

  const existing = await readExtractionManifest(store, unit.path, unit.unit);
  if (existing?.ok && existing.version === 2) {
    const details = (existing.manifest.details ?? {}) as { fileName?: string; remoteStatus?: string };
    assertSameSettings(input, unit, details as Record<string, unknown>);
    return { fileName: details.fileName ?? existing.manifest.files[0]?.name ?? unit.unit, reused: true, remoteStatus: details.remoteStatus ?? "stored" };
  }

  const startedAt = now().toISOString();
  stopIfAborted(dependencies.signal);
  await dependencies.onStage(`${unit.queryCode.toLowerCase()}_configuration`);
  const discovered = await discoverExport(api, input.range, unit.queryCode);
  const { query, profile } = discovered;
  const selectedFamily = query.familyFilter ? discovered.families.find(family => family.value === unit.family) : undefined;
  if (query.familyFilter && !selectedFamily) throw new NotAvailableError(`Family ${unit.family} is not authorized for ${unit.queryCode}`);
  const format = preferredFormat(input.format, discovered.formats, unit.queryCode);
  if (!format || !discovered.formats.includes(format)) throw new NotAvailableError(`Format ${format ?? "(none)"} is not authorized by ${unit.queryCode}`, { formats: discovered.formats });
  if (discovered.languages && discovered.languages.length > 0 && (!input.language || !discovered.languages.includes(input.language))) {
    throw new NotAvailableError(`Language is not authorized by ${unit.queryCode}`, { languages: discovered.languages });
  }
  // Queries without a language filter must receive null, as Access does.
  const language = discovered.languages ? input.language ?? discovered.languages[0] : undefined;
  const params = { family: unit.family, format, language, range: input.range, publishedAfter: input.resource === "labours" ? input.publishedAfter : undefined };
  const fileName = buildFileName(query, params, String(profile.value));
  const payload = buildExportPayload(query, profile, params, selectedFamily);

  stopIfAborted(dependencies.signal);
  // A run that was interrupted while it waited already launched this export: keep waiting for it instead of launching another one.
  const earlier = unit.remoteRequestId && unit.remoteRequestId !== "available" && await knownRemoteExport(api, unit.remoteRequestId, fileName, unit.queryCode) ? unit.remoteRequestId : undefined;
  await dependencies.onStage("request_status", { fileName });
  const current = earlier ? { status: "INPROGRESS", responseData: { requestQueryId: earlier } } as Json : await api.status(query, payload, fileName);
  let remoteRequestId = current.responseData?.requestQueryId as string | undefined;
  if (current.status === "AVAILABLE") {
    remoteRequestId = remoteRequestId ?? "available";
  } else if (current.status === "EXECUTE" || current.status === "PENDING") {
    if (!remoteRequestId) throw new UpstreamError("Renault did not return requestQueryId");
    stopIfAborted(dependencies.signal);
    // The id is saved before the export is launched, so an interruption from here on can continue the wait.
    await dependencies.onStage("launching", { remoteRequestId, fileName });
    await api.launch(query, { ...payload, queryRequestId: remoteRequestId });
  } else if (current.status !== "INPROGRESS") {
    const statusMessage = String(current.responseData?.requestQueryStatusMsg ?? current.errorMessage ?? "");
    // ASMDOR can report a stale duplicate of a Labour export as a status error while History already has the file.
    if (unit.queryCode === "TM01" && /failed to get the status/i.test(statusMessage)) remoteRequestId = "available";
    else throw new UpstreamError(statusMessage || `Unexpected Renault status ${String(current.status)}`);
  }

  const history = await waitForHistory(api, remoteRequestId ?? "available", fileName, unit.queryCode, dependencies);
  stopIfAborted(dependencies.signal);
  await dependencies.onStage("presigned_url", { remoteRequestId, fileName });
  const urlResponse = await api.downloadUrl(downloadPath(String(history.filePath ?? query.queryDownloadPath)), fileName, unit.queryCode);
  const downloadUrl = urlResponse.responseData?.downloadUrl;
  if (typeof downloadUrl !== "string" || !downloadUrl) throw new UpstreamError("Renault did not return a download URL");
  stopIfAborted(dependencies.signal);
  await dependencies.onStage("downloading", { remoteRequestId, fileName });
  const downloaded = await api.download(downloadUrl);

  await dependencies.onStage("s3_upload", { fileName });
  const contentType = normalizeContentType(downloaded.contentType);
  const storedName = safeFileName(fileName);
  // The export can be larger than memory: it goes to S3 in parts while it is downloaded, and its size is counted on the way.
  let size = 0;
  const counted = Readable.from((async function* () { for await (const chunk of downloaded.stream) { size += (chunk as Uint8Array).length; yield chunk; } })());
  await store.putStream(store.objectKey(unit.path, storedName), counted, contentType);
  if (size === 0) throw new UpstreamError("Renault returned an empty download");

  const remoteStatus = String(current.status ?? "UNKNOWN");
  const manifest = buildUnitManifest({
    input, requestId, unit: unit.unit, path: unit.path, startedAt, completedAt: now().toISOString(),
    details: {
      queryCode: unit.queryCode, queryDesc: query.queryDesc, fileName: storedName, contentType, size,
      range: input.range, family: unit.family, format, language: language ?? null, publishedAfter: params.publishedAfter ?? null,
      remoteRequestId: remoteRequestId ?? "available", remoteStatus, profile: String(profile.value),
      ...(input.resource === "parts" ? { modelIds: input.modelIds, ...(context.families ? { families: context.families } : {}) } : {}),
    },
  });
  await store.putJson(store.objectKey(unit.path, manifestFileName(unit.unit)), manifest);
  return { fileName: storedName, reused: false, remoteStatus };
}
