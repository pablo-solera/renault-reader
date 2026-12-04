import { describe, expect, test } from "bun:test";
import { Readable } from "node:stream";
import { zipSync, strToU8 } from "fflate";
import { NotAvailableError } from "@pablosla/core-reader/domain/errors";
import { extractUnit, type ExtractUnitDependencies } from "../src/application/use-cases/extract-unit.js";
import { deriveFamiliesUseCase } from "../src/application/use-cases/derive-families.js";
import { processUnitUseCase, StaleRunError, type ProcessUnitDependencies } from "../src/application/use-cases/process-unit.js";
import { resumeRequestUseCase } from "../src/application/use-cases/resume-request.js";
import { cancelRequestUseCase } from "../src/application/use-cases/cancel-request.js";
import { createGigyaTokenRequest, RenaultClient } from "../src/infrastructure/renault/client.js";
import { loadConfig, requireRenaultCredentials } from "../src/config.js";
import { initialUnits } from "../src/domain/units.js";
import { validateLabourInput, validatePartsInput } from "../src/domain/validation.js";
import type { RenaultRequestState, UnitSummary } from "../src/domain/request.js";
import { fakeRenault, jsonZip, memoryLocks, memoryQueue, memoryRepository, memoryStore, query } from "./helpers/fakes.js";

const now = new Date("2026-11-17T10:00:00Z");
const requestId = "00000000-0000-4000-8000-000000000001";
const labour = validateLabourInput({ manufacturer: "RENAULT", language: "en", selection: { family: "X1310", format: "json.zip", range: "active" } }, now);
const parts = (over: Record<string, unknown> = {}) => validatePartsInput({ manufacturer: "DACIA", axCode: "5208", edition: "02/0", selection: { description: "Bigster", family: "X1310", modelIds: ["M1"], range: "active", ...over } }, now);

function setup(options: Parameters<typeof fakeRenault>[0] = {}, overrides: Partial<ExtractUnitDependencies> = {}) {
  const renault = fakeRenault(options);
  const memory = memoryStore("pfx");
  const dependencies: ExtractUnitDependencies = { api: renault.api, store: memory.store, pollIntervalMs: 1, timeoutMs: 2000, onStage: async () => undefined, now: () => now, ...overrides };
  return { ...renault, ...memory, dependencies };
}

describe("the History wait", () => {
  test("never takes an old export with the same file name when the launched id is known", async () => {
    const { api, calls, dependencies } = setup();
    api.history = async () => {
      calls.history++;
      const fileName = calls.status.at(-1)!;
      // Yesterday's completed export has the same file name but another request id; ours shows up on the third poll.
      const rows = [{ requestedQueryId: "old-1", fileName, queryLabel: "TM01 - desc", exportStatus: "Completed", filePath: "biz/old/" }];
      if (calls.history >= 3) rows.push({ requestedQueryId: "remote-1", fileName, queryLabel: "TM01 - desc", exportStatus: "Completed", filePath: "biz/new/" });
      return { responseData: rows };
    };
    await extractUnit({ requestId, input: labour, unit: initialUnits(labour)[0]! }, dependencies);
    expect(calls.history).toBe(3);
    expect(calls.downloadUrl[0]).toContain("new|");
  });

  test("compares ids as text, so a number from one call matches a string from the other", async () => {
    const { api, calls, dependencies } = setup();
    api.history = async () => ({ responseData: [{ requestedQueryId: 1, fileName: calls.status.at(-1), exportStatus: "Completed", filePath: "biz/path/x/" }] });
    api.status = async (_q, _p, fileName) => { calls.status.push(fileName); return { status: "EXECUTE", responseData: { requestQueryId: "1" } }; };
    await extractUnit({ requestId, input: labour, unit: initialUnits(labour)[0]! }, dependencies);
    expect(calls.history).toBe(0);
  });

  test("a poll that fails for a transient reason is tried again instead of ending a wait that can last hours", async () => {
    const { api, calls, dependencies } = setup();
    const history = api.history;
    let failures = 0;
    api.history = async () => { if (failures++ < 2) throw Object.assign(new Error("fetch failed"), { code: "ECONNRESET" }); return history(); };
    const warnings: string[] = [];
    const result = await extractUnit({ requestId, input: labour, unit: initialUnits(labour)[0]! }, { ...dependencies, warn: event => { warnings.push(event); } });
    expect(result.reused).toBe(false);
    expect(warnings).toEqual(["history_poll_failed", "history_poll_failed"]);
    expect(calls.launch).toBe(1);
  });

  test("a failure that retrying cannot fix still ends the wait", async () => {
    const { api, dependencies } = setup();
    api.history = async () => { throw new NotAvailableError("not authorised"); };
    await expect(extractUnit({ requestId, input: labour, unit: initialUnits(labour)[0]! }, dependencies)).rejects.toBeInstanceOf(NotAvailableError);
  });

  test("a state write that fails while waiting does not end the wait", async () => {
    const { dependencies } = setup({ pendingPolls: 2 }, { onStage: async stage => { if (stage === "waiting_for_renault") throw new Error("redis down"); } });
    const result = await extractUnit({ requestId, input: labour, unit: initialUnits(labour)[0]! }, dependencies);
    expect(result.reused).toBe(false);
  });
});

describe("an interrupted wait is continued, not launched twice", () => {
  test("the id saved by the earlier run is reused while History still knows it", async () => {
    const { api, calls, objects, dependencies } = setup();
    const downloadUrl = api.downloadUrl;
    api.downloadUrl = async () => { throw new Error("interrupted"); };
    await extractUnit({ requestId, input: labour, unit: initialUnits(labour)[0]! }, dependencies).catch(() => undefined);
    expect(calls.launch).toBe(1);

    api.downloadUrl = downloadUrl;
    const statusCalls = calls.status.length;
    const unit: UnitSummary = { ...initialUnits(labour)[0]!, remoteRequestId: "remote-1" };
    const result = await extractUnit({ requestId, input: labour, unit }, dependencies);
    expect(result.reused).toBe(false);
    expect(calls.launch).toBe(1);
    expect(calls.status.length).toBe(statusCalls);
    expect(JSON.parse(String(objects.get(`pfx/${unit.path}/${unit.unit}_completed.json`))).details.remoteRequestId).toBe("remote-1");
  });

  test("an id History no longer knows is dropped and the export is launched again", async () => {
    const { calls, dependencies } = setup();
    const unit: UnitSummary = { ...initialUnits(labour)[0]!, remoteRequestId: "gone-7" };
    await extractUnit({ requestId, input: labour, unit }, dependencies);
    expect(calls.status).toHaveLength(1);
    expect(calls.launch).toBe(1);
  });
});

describe("a stored unit is only reused with the settings it was extracted with", () => {
  async function extractedParts(input = parts()) {
    const s = setup();
    const unit: UnitSummary = { ...initialUnits(input)[0]!, unit: "REF01", queryCode: "REF01", path: "RENAULT/DACIA/parts/s/02-0/20261117/REF01" };
    await extractUnit({ requestId, input, unit }, s.dependencies);
    return { ...s, unit };
  }

  test("another model selection in the same folder is refused instead of silently reusing the first export", async () => {
    const first = await extractedParts();
    await expect(extractUnit({ requestId, input: parts({ modelIds: ["M1", "M2"] }), unit: first.unit }, first.dependencies)).rejects.toMatchObject({ code: "CONFLICT", details: { differences: { modelIds: { stored: ["M1"], requested: ["M1", "M2"] } } } });
  });

  test("another range is refused", async () => {
    const first = await extractedParts();
    await expect(extractUnit({ requestId, input: parts({ range: "old" }), unit: first.unit }, first.dependencies)).rejects.toMatchObject({ code: "CONFLICT" });
  });

  test("the same settings reuse it without calling Renault", async () => {
    const first = await extractedParts();
    const callsBefore = first.calls.status.length;
    expect((await extractUnit({ requestId, input: parts(), unit: first.unit }, first.dependencies)).reused).toBe(true);
    expect(first.calls.status.length).toBe(callsBefore);
  });
});

describe("REF04 and REF05 are read by the reader, so they are requested as json", () => {
  test("the json format is chosen over the first one the account lists", async () => {
    const queries = ["REF04", "REF05"].map(code => query(code, { formatList: [{ value: "csv" }, { value: "json" }] }));
    const { calls, dependencies } = setup({ queries });
    const input = parts();
    const unit: UnitSummary = { ...initialUnits(input)[0]!, unit: "REF04", queryCode: "REF04", path: "RENAULT/DACIA/parts/s/02-0/20261117/REF04" };
    await extractUnit({ requestId, input, unit }, dependencies);
    expect(calls.status[0]).toContain(".json");
  });
});

describe("a download goes to S3 as a stream and is never empty", () => {
  test("an empty export fails instead of writing a manifest", async () => {
    const { api, objects, dependencies } = setup();
    api.download = async () => ({ stream: Readable.from([]), contentType: "zip" });
    await expect(extractUnit({ requestId, input: labour, unit: initialUnits(labour)[0]! }, dependencies)).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
    expect([...objects.keys()].some(key => key.endsWith("_completed.json"))).toBe(false);
  });
});

describe("families are never derived from nothing", () => {
  const input = parts();
  const store = (ref04: Uint8Array, ref05: Uint8Array) => {
    const memory = memoryStore();
    memory.objects.set("p/ref04.zip", ref04);
    memory.objects.set("p/ref05.zip", ref05);
    const units = [
      { unit: "REF04", queryCode: "REF04", family: "X", path: "p", status: "completed", fileName: "ref04.zip" },
      { unit: "REF05", queryCode: "REF05", family: "X", path: "p", status: "completed", fileName: "ref05.zip" },
    ] as UnitSummary[];
    return { store: memory.store, units };
  };
  const models = [{ modelId: "M1", familyVehicle: "X13", bodyType: "SUV", engineType: "E1" }];
  const powertrain = [{ familyVehicle: "X13", bodyType: "SUV", engineType: "E1", familyEngine: "ENG", familyGearbox: "GB" }];

  test("a selected model that REF04 does not list fails as NOT_AVAILABLE", async () => {
    const { store: s, units } = store(jsonZip([{ modelId: "OTHER", familyVehicle: "X99" }]), jsonZip(powertrain));
    await expect(deriveFamiliesUseCase(input, units, s)).rejects.toMatchObject({ code: "NOT_AVAILABLE", details: { modelIds: ["M1"] } });
  });

  test("an archive without JSON records (a csv export) fails and asks for json", async () => {
    const { store: s, units } = store(zipSync({ "data.csv": strToU8("a,b\n1,2") }), jsonZip(powertrain));
    await expect(deriveFamiliesUseCase(input, units, s)).rejects.toThrow("request the json format");
  });

  test("models that match no powertrain row give no families, and that is an error", async () => {
    const { store: s, units } = store(jsonZip(models), jsonZip([{ familyVehicle: "NOPE", bodyType: "SUV", engineType: "E1" }]));
    await expect(deriveFamiliesUseCase(input, units, s)).rejects.toMatchObject({ code: "NOT_AVAILABLE" });
  });

  test("matching records give the families", async () => {
    const { store: s, units } = store(jsonZip(models), jsonZip(powertrain));
    expect(await deriveFamiliesUseCase(input, units, s)).toEqual(["X13", "ENG", "GB"]);
  });
});

describe("what a failure says about the account", () => {
  const settings = { apiBase: "https://asmdor.test/api/", gigyaBase: "https://gigya.test", gigyaApiKey: "k", email: "someone@example.test", password: "secret", timeoutMs: 1000, downloadTimeoutMs: 1000, tokenTtlSeconds: 60 };
  const tokens = { getAccessToken: async () => "t", renewAccessToken: async () => "t2" };

  test("an error message never contains the account e-mail nor the body of the upstream answer", async () => {
    const fetcher = (async () => new Response(JSON.stringify({ secret: "leaked-detail", user: "someone@example.test" }), { status: 400 })) as unknown as typeof fetch;
    const client = new RenaultClient(settings, tokens, fetcher);
    for (const call of [() => client.history(), () => client.applicability()]) {
      const error = await call().catch(value => value as Error);
      expect(error.message).not.toContain("someone@example.test");
      expect(error.message).not.toContain("leaked-detail");
      expect(error.message).toContain("HTTP 400");
    }
    const failing = new RenaultClient(settings, tokens, (async () => { throw new Error("connect to https://asmdor.test/api/rest/v1/history/get/someone%40example.test failed"); }) as unknown as typeof fetch);
    expect((await failing.history().catch(value => value as Error)).message).toBe("ASMDOR history request failed: connect to https://asmdor.test/api/rest/v1/history/get/someone%40example.test failed");
  });

  test("a transient gateway error on a read is retried, but launching an export is not", async () => {
    let calls = 0;
    const flaky = (async () => ++calls < 3 ? new Response("down", { status: 503 }) : new Response(JSON.stringify({ responseData: [] }), { status: 200 })) as unknown as typeof fetch;
    expect(await new RenaultClient(settings, tokens, flaky).history()).toEqual({ responseData: [] });
    expect(calls).toBe(3);
    calls = 0;
    const always503 = (async () => { calls++; return new Response("down", { status: 503 }); }) as unknown as typeof fetch;
    await expect(new RenaultClient(settings, tokens, always503).launch({ queryService: "rest/launch/TM01" } as never, {})).rejects.toMatchObject({ code: "UPSTREAM_ERROR" });
    expect(calls).toBe(1);
  });

  test("a permanent upstream status is never used as the HTTP status of the answer", async () => {
    const client = new RenaultClient(settings, tokens, (async () => new Response("{}", { status: 404 })) as unknown as typeof fetch);
    const error = await client.profileData("x").catch(value => value);
    expect(error).toMatchObject({ code: "UPSTREAM_ERROR", details: { status: 404 } });
  });

  test("the download is a stream, not bytes held in memory", async () => {
    const client = new RenaultClient(settings, tokens, (async () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "application/zip" } })) as unknown as typeof fetch);
    const downloaded = await client.download("https://files.test/x");
    const chunks: Buffer[] = [];
    for await (const chunk of downloaded.stream) chunks.push(Buffer.from(chunk as Buffer));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from([1, 2, 3]));
    expect(downloaded.contentType).toBe("application/zip");
  });

  test("missing credentials are a 503 (UNAVAILABLE), not an internal error", () => {
    expect(() => requireRenaultCredentials(loadConfig({}))).toThrow(expect.objectContaining({ code: "UNAVAILABLE" }) as never);
    expect(createGigyaTokenRequest).toBeDefined();
  });
});

describe("a run that was replaced", () => {
  const base = (): RenaultRequestState => ({ requestId, resource: "labours", status: "running", stage: "x", progress: 0, input: labour, units: initialUnits(labour), familiesPending: false, runId: "old", createdAt: "t", updatedAt: "t" } as unknown as RenaultRequestState);

  function process(update: ProcessUnitDependencies["state"]["update"], state = base()) {
    const events: string[] = [];
    const deps: ProcessUnitDependencies = {
      state: { get: async () => state, update },
      cancellation: { isRequested: async () => false, finalize: async () => undefined },
      worker: { isShuttingDown: () => false },
      extract: async (_s, _i, hooks) => { await hooks.onStage("downloading", { remoteRequestId: "remote-9", fileName: "f.zip" }); return { fileName: "f.zip", reused: false, remoteStatus: "EXECUTE" }; },
      families: async () => [],
      queue: { next: async () => "job" },
      locks: { releaseAll: async () => undefined },
      logger: { info: event => { events.push(event); }, error: event => { events.push(`error:${event}`); } },
    };
    return { run: () => processUnitUseCase({ requestId, runId: "old", index: 0 }, deps), events };
  }

  test("stops without touching the state of the run that replaced it", async () => {
    const { run, events } = process(async () => { throw new StaleRunError(); });
    expect(await run()).toEqual({ kind: "skipped", reason: "stale" });
    expect(events).not.toContain("error:unit_failed");
  });

  test("the id of the export launched in Renault is saved with the unit", async () => {
    const saved: Array<Partial<RenaultRequestState>> = [];
    const { run } = process(async (_id, patch) => { saved.push(patch); return null; });
    await run();
    const withId = saved.find(patch => patch.units?.[0]?.remoteRequestId);
    expect(withId?.units?.[0]).toMatchObject({ remoteRequestId: "remote-9", fileName: "f.zip" });
  });

  test("a progress write that fails does not abort the extraction", async () => {
    const { run, events } = process(async (_id, patch) => { if (String(patch.stage).includes("downloading")) throw new Error("redis down"); return null; });
    expect(await run()).toMatchObject({ kind: "completed" });
    expect(events).toContain("error:progress_update_failed");
  });
});

describe("resume and cancel are guarded by the state they read", () => {
  async function failed() {
    const repo = memoryRepository();
    const queue = memoryQueue();
    const locks = memoryLocks();
    const state = { requestId, resource: "labours", status: "failed", stage: "failed", progress: 0, input: labour, units: initialUnits(labour), familiesPending: false, runId: "old", queueJobId: "old-job", error: "boom", createdAt: "t", updatedAt: "t" } as unknown as RenaultRequestState;
    await repo.repository.create(state);
    return { repo, queue, locks, deps: { repository: repo.repository, queue: queue.queue, locks: locks.locks, isHeartbeatAlive: async () => false, queueName: "q" } };
  }

  test("the new run is saved before its job exists", async () => {
    const { repo, queue, deps } = await failed();
    const seen: Array<string | undefined> = [];
    await resumeRequestUseCase(requestId, false, { ...deps, queue: { ...queue.queue, enqueue: async job => { seen.push(repo.states.get(requestId)?.runId); return queue.queue.enqueue(job); } } });
    expect(seen).toEqual([repo.states.get(requestId)!.runId]);
    expect(seen[0]).not.toBe("old");
  });

  test("a second resume that loses the race queues nothing and frees its lock", async () => {
    const { queue, locks, deps } = await failed();
    await expect(resumeRequestUseCase(requestId, false, { ...deps, repository: { ...deps.repository, patch: async () => null } })).rejects.toThrow("changed while it was being resumed");
    expect(queue.jobs.size).toBe(0);
    expect(locks.owners.size).toBe(0);
  });

  test("a request that completed meanwhile is not turned into cancelling", async () => {
    const { repo, queue, locks } = await failed();
    await repo.repository.patch(requestId, { status: "running" });
    const flags = new Set<string>();
    const deps = { repository: { ...repo.repository, patch: async (id: string, patch: Partial<RenaultRequestState>, deleted?: string[], guard?: Partial<RenaultRequestState>) => { await repo.repository.patch(id, { status: "completed" }); return repo.repository.patch(id, patch, deleted, guard); } }, queue: queue.queue, locks: locks.locks, flags: { request: async (id: string) => { flags.add(id); }, clear: async (id: string) => { flags.delete(id); } } };
    await expect(cancelRequestUseCase(requestId, deps)).rejects.toThrow("changed while it was being cancelled");
    expect(flags.size).toBe(0);
    expect(repo.states.get(requestId)!.status).toBe("completed");
  });
});

describe("configuration", () => {
  test(".env.example, copied as it is, starts the service with the defaults for its blank values", async () => {
    const { readFileSync } = await import("node:fs");
    const lines = readFileSync(".env.example", "utf8").split(/\r?\n/).filter(line => line.trim() && !line.startsWith("#"));
    const settings = loadConfig(Object.fromEntries(lines.map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])));
    expect(settings.S3_BUCKET).toBe("magnets-reader-dev");
    expect(settings.S3_ENDPOINT).toBeUndefined();
  });
});
