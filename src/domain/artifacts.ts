import type { Artifact } from "@pablosla/core-reader/contract/v1";
import { manifestFileName } from "@pablosla/core-reader/contract/manifest";
import type { RenaultRequestState } from "./request.js";

function contentTypeOf(fileName: string) {
  if (/\.zip$/i.test(fileName)) return "application/zip";
  if (/\.(tar\.gz|tgz|gz)$/i.test(fileName)) return "application/gzip";
  if (/\.json$/i.test(fileName)) return "application/json";
  return "application/octet-stream";
}

export type ObjectLocator = { objectKey(...parts: string[]): string; bucket: string };

/**
 * Each unit contributes its folder (a prefix, not downloadable) and, once stored, the raw export and its manifest.
 * A labour request has a single unit, so its raw export is the primary artifact; parts have many, so none is.
 */
export function requestArtifacts(state: RenaultRequestState, locator: ObjectLocator): Artifact[] {
  return state.units.flatMap(unit => {
    const artifacts: Artifact[] = [{ name: unit.unit, kind: "prefix", primary: false, location: { bucket: locator.bucket, key: locator.objectKey(unit.path) } }];
    if (unit.status === "completed" && unit.fileName) {
      artifacts.push(
        { name: unit.fileName, kind: "file", contentType: contentTypeOf(unit.fileName), primary: state.resource === "labours", location: { bucket: locator.bucket, key: locator.objectKey(unit.path, unit.fileName) } },
        { name: manifestFileName(unit.unit), kind: "file", contentType: "application/json", primary: false, location: { bucket: locator.bucket, key: locator.objectKey(unit.path, manifestFileName(unit.unit)) } },
      );
    }
    return artifacts;
  });
}
