import { NotAvailableError, NotReadyError } from "@pablosla/core-reader/domain/errors";
import type { ArtifactStore } from "../ports/artifact-store.js";
import { deriveFamilies, selectPowertrain } from "../../domain/powertrain.js";
import type { PartsInput, UnitSummary } from "../../domain/request.js";
import { readZipRecords } from "../renault/archive-records.js";

async function records(store: ArtifactStore, units: UnitSummary[], code: string): Promise<any[]> {
  const unit = units.find(item => item.queryCode === code && item.status === "completed" && item.fileName);
  if (!unit) throw new NotReadyError(`${code} has not been stored yet`, { code });
  const found = readZipRecords(await store.getBytes(store.objectKey(unit.path, unit.fileName!))) as any[];
  // An archive without JSON records (a csv export, or an unexpected layout) would make every later step look like it has nothing to do.
  if (!found.length) throw new NotAvailableError(`${code} has no JSON records: request the json format so the families can be derived`, { code });
  return found;
}

/**
 * Families for the PR08 and PR03 exports: the REF05 powertrain rows that match the selected REF04 models (Access rules),
 * reduced to their distinct vehicle, engine, gearbox and battery families. Both archives are only read; they stay as stored.
 */
export async function deriveFamiliesUseCase(input: PartsInput, units: UnitSummary[], store: ArtifactStore): Promise<string[]> {
  const selected = new Set(input.modelIds);
  const models = (await records(store, units, "REF04")).filter(record => selected.has(String(record.modelId)));
  const missing = [...selected].filter(modelId => !models.some(record => String(record.modelId) === modelId));
  if (missing.length) throw new NotAvailableError(`REF04 has no record for the selected model(s) ${missing.join(", ")}`, { modelIds: missing });
  const powertrain = await records(store, units, "REF05");
  const families = deriveFamilies(selectPowertrain(powertrain, models));
  if (!families.length) throw new NotAvailableError("No vehicle, engine, gearbox or battery family was found for the selected models: no parts data would be extracted", { modelIds: input.modelIds });
  return families;
}
