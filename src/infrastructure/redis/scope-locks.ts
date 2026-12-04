import { ConflictError } from "@pablosla/core-reader/domain/errors";
import { createFolderLocks, type FolderLockRedis } from "@pablosla/core-reader/infrastructure/redis/folder-locks";
import type { ScopeLocks } from "../../application/ports/scope-locks.js";

/**
 * Scope folders are locked with core's folder locks (atomic, all or nothing). The Redis keys are the ones this reader has always used
 * (`renault-reader:scope-lock:{hash}`), and a lock written by the earlier implementation (the plain request id) still counts as the request's own.
 */
export function createRedisScopeLocks(client: FolderLockRedis, options: { bucket: string; ttlMs: number }): ScopeLocks {
  const locks = createFolderLocks(client, { namespace: "renault-reader", bucket: options.bucket, ttlSeconds: Math.ceil(options.ttlMs / 1000), kind: "scope-lock" });
  return {
    async claim(paths, requestId) {
      try { await locks.claim(requestId, paths); return { ok: true }; }
      catch (error) {
        if (error instanceof ConflictError) return { ok: false, path: String(error.details?.path ?? paths[0] ?? "") };
        throw error;
      }
    },
    release: (paths, requestId) => locks.release(requestId, paths),
  };
}
