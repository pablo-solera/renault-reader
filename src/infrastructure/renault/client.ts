import { Readable } from "node:stream";
import { UpstreamError } from "@pablosla/core-reader/domain/errors";
import { isTransientNetworkError } from "@pablosla/core-reader/application/job-lifecycle";
import { TokenError, type AccessTokenProvider, type TokenResponse } from "@pablosla/core-reader/infrastructure/auth/token-pool";
import type { RenaultApi } from "../../application/ports/renault-api.js";
import type { Json, RenaultQuery } from "../../domain/renault-query.js";

export type RenaultClientSettings = {
  apiBase: string;
  gigyaBase: string;
  gigyaApiKey: string;
  email: string;
  password: string;
  timeoutMs: number;
  downloadTimeoutMs: number;
  tokenTtlSeconds: number;
};

class RenaultApiError extends UpstreamError {
  constructor(message: string, readonly status?: number, options?: ErrorOptions) {
    super(message, status === undefined ? undefined : { status }, options);
    this.name = "RenaultApiError";
  }
}

const joinUrl = (base: string, path: string) => /^https?:\/\//i.test(path) ? path : `${base.replace(/\/$/, "")}/${path.replace(/^\//, "")}`;

/** Messages name the service, never the path: some paths carry the account e-mail, and error messages end up in Redis, logs and API responses. */
async function jsonResponse(response: Response, service: string): Promise<Json> {
  const text = await response.text();
  let body: any;
  try { body = text ? JSON.parse(text) : {}; } catch { throw new RenaultApiError(`${service} returned invalid JSON`, response.status); }
  if (!response.ok) {
    const detail = typeof body?.message === "string" ? `: ${body.message.slice(0, 200)}` : typeof body?.errorMessage === "string" ? `: ${body.errorMessage.slice(0, 200)}` : "";
    throw new RenaultApiError(`${service} returned HTTP ${response.status}${detail}`, response.status);
  }
  if (!body || typeof body !== "object") throw new RenaultApiError(`${service} returned an invalid object`, response.status);
  return body;
}

const network = (service: string) => (error: unknown): never => {
  throw new RenaultApiError(`${service} request failed: ${error instanceof Error ? error.message : String(error)}`, undefined, { cause: error });
};

const TRANSIENT_STATUSES = new Set([408, 429, 502, 503, 504]);
const isTransient = (error: unknown) => error instanceof RenaultApiError && (error.status === undefined ? isTransientNetworkError(error.cause ?? error) : TRANSIENT_STATUSES.has(error.status));
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

const asTokenError = (error: unknown) => new TokenError(error instanceof Error ? error.message : String(error), error instanceof RenaultApiError ? error.status : undefined);

/**
 * Gigya login followed by the ASMDOR token exchange. The result fits core's `AccessTokenPool` (its request function),
 * but it is not OAuth client-credentials: the account's e-mail and password are signed in with Gigya first.
 * A rejected login is permanent (`TokenError` with a 4xx status); network problems are transient.
 */
export function createGigyaTokenRequest(settings: RenaultClientSettings, fetcher: typeof fetch = fetch) {
  return async function requestToken(): Promise<TokenResponse> {
    if (!settings.gigyaApiKey) throw new TokenError("GIGYA_API_KEY is required", 400);
    if (!settings.email || !settings.password) throw new TokenError("RENAULT_EMAIL and RENAULT_PASSWORD are required", 400);
    const form = new URLSearchParams({
      apiKey: settings.gigyaApiKey,
      loginID: settings.email.trim().toLowerCase(),
      password: settings.password,
      sessionExpiration: "600",
      pageURL: "https://asmdor.renault.com/",
    });
    const response = await fetcher(`${settings.gigyaBase}/accounts.login`, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
      body: form,
      signal: AbortSignal.timeout(settings.timeoutMs),
    }).catch(error => { throw new TokenError(`Gigya login request failed: ${error instanceof Error ? error.message : String(error)}`); });
    const body = await jsonResponse(response, "Gigya login").catch(error => { throw asTokenError(error); });
    if (body.errorCode !== 0 || body.status === "FAIL") throw new TokenError(`Gigya rejected login (${body.errorCode ?? "unknown"})`, 403);
    if (body.isActive !== true) throw new TokenError("Gigya account is not active", 403);
    const proof = { UID: body.UID, UIDSignature: body.UIDSignature, signatureTimestamp: body.signatureTimestamp };
    if (Object.values(proof).some(value => typeof value !== "string" || !value)) throw new TokenError("Gigya did not return a valid signed identity", 502);

    const exchange = await fetcher(joinUrl(settings.apiBase, "v1/user/gigya/accessToken"), {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(proof),
      signal: AbortSignal.timeout(settings.timeoutMs),
    }).catch(error => { throw new TokenError(`ASMDOR token exchange failed: ${error instanceof Error ? error.message : String(error)}`); });
    const exchanged = await jsonResponse(exchange, "ASMDOR token exchange").catch(error => { throw asTokenError(error); });
    if (typeof exchanged.accessToken !== "string" || !exchanged.accessToken) throw new TokenError("ASMDOR did not return accessToken", 502);
    // ASMDOR does not state how long the token lives: the configured lifetime decides when it is replaced (a 401 replaces it sooner).
    return { access_token: exchanged.accessToken, expires_in: settings.tokenTtlSeconds };
  };
}

export class RenaultClient implements RenaultApi {
  constructor(private readonly settings: RenaultClientSettings, private readonly tokens: AccessTokenProvider, private readonly fetcher: typeof fetch = fetch) {}

  /** `label` names the call in errors (never the path). Calls that only read, or ask for a status, are retried on transient failures; launching an export is not. */
  private async request(path: string, label: string, init: RequestInit = {}, options: { retry?: boolean } = {}): Promise<Json> {
    const attempts = options.retry === false ? 1 : 3;
    for (let attempt = 0; ; attempt++) {
      try { return await this.requestOnce(path, label, init); }
      catch (error) {
        if (attempt + 1 >= attempts || !isTransient(error)) throw error;
        await pause(500 * 2 ** attempt);
      }
    }
  }

  private async requestOnce(path: string, label: string, init: RequestInit): Promise<Json> {
    let token = await this.tokens.getAccessToken();
    for (let attempt = 0; ; attempt++) {
      const headers = new Headers(init.headers);
      headers.set("Accept", "application/json");
      headers.set("Content-Type", "application/json");
      headers.set("Authorization", `Bearer ${token}`);
      const response = await this.fetcher(joinUrl(this.settings.apiBase, path), { ...init, headers, signal: AbortSignal.timeout(this.settings.timeoutMs) }).catch(network(label));
      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel();
        token = await this.tokens.renewAccessToken(token);
        continue;
      }
      return jsonResponse(response, label);
    }
  }

  applicability() {
    return this.request(`v1/apigee/partnerApplicability/GIGYAUSER/${encodeURIComponent(this.settings.email)}`, "ASMDOR applicability", { method: "POST", body: JSON.stringify({}) });
  }

  profileData(commercialName: string) {
    return this.request(`rest/v1/profile/getProfileData/${encodeURIComponent(commercialName)}`, "ASMDOR profile");
  }

  queries(profileValue: string, role: string) {
    return this.request(`rest/v1/query/get/profile/${encodeURIComponent(profileValue)}`, "ASMDOR queries", { method: "POST", body: JSON.stringify(role) });
  }

  nonConfidentialFamilies(familyType: string, profile: string, brand: unknown) {
    return this.request("rest/newDialo/getNonConfidentialFamily", "ASMDOR families", { method: "POST", body: JSON.stringify({ familyType, profile, brand }) });
  }

  async status(query: RenaultQuery, payload: Json, fileName: string): Promise<Json> {
    try {
      return await this.request("rest/v1/requestquery/get/status", "ASMDOR status", {
        method: "POST",
        body: JSON.stringify({ ...payload, queryLabel: `${query.queryCode} - ${query.queryDesc}`, queryid: query.id, fileName }),
      });
    } catch (error) {
      if (error instanceof RenaultApiError && error.status === 500) return { status: "STATUS_ERROR", errorMessage: error.message };
      throw error;
    }
  }

  async launch(query: RenaultQuery, payload: Json): Promise<void> {
    await this.request(query.queryService, "ASMDOR launch", { method: "POST", body: JSON.stringify(payload) }, { retry: false });
  }

  history() {
    return this.request(`rest/v1/history/get/${encodeURIComponent(this.settings.email)}`, "ASMDOR history", { method: "POST", body: JSON.stringify({ headers: { "Content-Type": "application/json" } }) });
  }

  downloadUrl(filePath: string, fileName: string, queryCode: string) {
    return this.request("rest/s3/get/downloadURL", "ASMDOR download URL", { method: "POST", body: JSON.stringify({ filePath, fileName, queryCode }) });
  }

  /** A direct GET to the presigned URL: it must not receive the ASMDOR bearer token. The body is returned as a stream, never read into memory. */
  async download(url: string) {
    const response = await this.fetcher(url, { signal: AbortSignal.timeout(this.settings.downloadTimeoutMs) }).catch(network("Renault download"));
    if (!response.ok) throw new RenaultApiError(`Renault download returned HTTP ${response.status}`, response.status);
    if (!response.body) throw new RenaultApiError("Renault download has no body", response.status);
    return { stream: Readable.fromWeb(response.body as never), contentType: response.headers.get("content-type") };
  }
}
