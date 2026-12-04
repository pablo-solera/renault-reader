import { ConflictError } from "@pablosla/core-reader/domain/errors";
import type { RequestInput, UnitSummary } from "../../domain/request.js";

/** The settings a stored unit was extracted with must be the ones requested: the same folder holds one export, not one per setting. */
export function assertSameSettings(input: RequestInput, unit: UnitSummary, details: Record<string, unknown>) {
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
export const preferredFormat = (requested: string | undefined, formats: string[], queryCode: string) => {
  if (requested) return requested;
  if (READ_BY_READER.has(queryCode)) return formats.find(format => format.toLowerCase() === "json") ?? formats[0];
  return formats[0];
};

