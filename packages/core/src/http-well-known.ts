import {
  talvyDiscoveryManifestSchema,
  type TalvyDiscoveryManifest,
} from "./discovery-schema.js";
import {
  buildDiscoveryLinkHeader,
  buildWwwAuthenticateHeader,
  createDiscoveryManifest,
  hasEntityAuthorizeRead,
  resolveReadableEntities,
  type CreateDiscoveryManifestOptions,
  type DiscoveryLinkHeaderOptions,
} from "./discovery.js";
import { TalvyError } from "./errors.js";
import { hasSession } from "./http-security.js";
import type { TalvyRuntime } from "./runtime.js";
import type { TalvyContext } from "./types.js";

const DEFAULT_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300";
const DEFAULT_RESOURCE_METADATA_URL = "/.well-known/oauth-protected-resource";
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export interface TalvyWellKnownAuthOptions<TCtx extends TalvyContext = TalvyContext> {
  /** Set to false only for an intentionally public catalog. */
  readonly requireAuthForCatalog?: boolean;
  /** Missing or invalid sessions receive 401 by default. */
  readonly getContext?: (req: Request) => Promise<TCtx | null> | TCtx | null;
  /** RFC 9728 OAuth protected resource metadata URL used in `WWW-Authenticate` on `401` responses. */
  readonly resourceMetadataUrl?: string;
  /** Optional RFC 8288 `Link` header (string or discovery path options) attached to responses. */
  readonly discoveryLinkHeader?: string | DiscoveryLinkHeaderOptions;
}

export type TalvyWellKnownOptions<TCtx extends TalvyContext = TalvyContext> =
  | ({
      readonly runtime: TalvyRuntime<TCtx>;
      readonly cacheControl?: string;
    } & CreateDiscoveryManifestOptions<TCtx> &
      TalvyWellKnownAuthOptions<TCtx>)
  | ({
      readonly manifest: TalvyDiscoveryManifest;
      readonly cacheControl?: string;
    } & TalvyWellKnownAuthOptions<TCtx>);

function resolveOptionalLinkHeader(
  option: string | DiscoveryLinkHeaderOptions | undefined,
): string | undefined {
  if (option === undefined) {
    return undefined;
  }
  if (typeof option === "string") {
    if (CONTROL_CHAR_PATTERN.test(option)) {
      throw new TalvyError("INVALID_INPUT", "Invalid discoveryLinkHeader value");
    }
    return option;
  }
  return buildDiscoveryLinkHeader(option);
}

/**
 * Serves the discovery manifest for `GET /.well-known/talvy.json`.
 * Requires a session unless `requireAuthForCatalog` is explicitly false.
 */
export function createTalvyWellKnownFetchHandler<TCtx extends TalvyContext = TalvyContext>(
  options: TalvyWellKnownOptions<TCtx>,
): (req?: Request) => Promise<Response> {
  const manifest: TalvyDiscoveryManifest =
    "manifest" in options
      ? talvyDiscoveryManifestSchema.parse(options.manifest)
      : createDiscoveryManifest(options.runtime, options);
  const defaultLink = buildDiscoveryLinkHeader({
    ...(manifest.endpoints.rpc !== undefined ? { rpcPath: manifest.endpoints.rpc } : {}),
    mcpPath: manifest.endpoints.mcp ?? null,
    ...(manifest.endpoints.manifest !== undefined ? { manifestPath: manifest.endpoints.manifest } : {}),
    ...(manifest.endpoints.llms !== undefined ? { llmsPath: manifest.endpoints.llms } : {}),
    ...(manifest.endpoints.index !== undefined ? { indexPath: manifest.endpoints.index } : {}),
  });
  const body = JSON.stringify(manifest);
  const linkHeader = resolveOptionalLinkHeader(options.discoveryLinkHeader);
  if (options.cacheControl !== undefined &&
      (options.cacheControl.trim() === "" || CONTROL_CHAR_PATTERN.test(options.cacheControl))) {
    throw new TalvyError("INVALID_INPUT", "Invalid Cache-Control header value");
  }
  const wwwAuthenticateHeader = buildWwwAuthenticateHeader({
    resourceMetadataUrl: options.resourceMetadataUrl ?? DEFAULT_RESOURCE_METADATA_URL,
  });

  const runtimeOptions = "runtime" in options ? options : null;
  const needsPerCallerAuthz =
    runtimeOptions !== null && hasEntityAuthorizeRead(runtimeOptions.runtime);

  if (options.requireAuthForCatalog === false) {
    if (!needsPerCallerAuthz) {
      const headers: Record<string, string> = {
        "content-type": "application/json; charset=utf-8",
        "cache-control": options.cacheControl ?? DEFAULT_CACHE_CONTROL,
        ...(linkHeader !== undefined ? { link: linkHeader } : {}),
      };
      return async (req) => {
        const isHead = req?.method.toUpperCase() === "HEAD";
        return new Response(isHead ? null : body, { headers });
      };
    }

    const getContext = options.getContext;
    return async (req) => {
      const isHead = req?.method.toUpperCase() === "HEAD";
      const ctx = req && getContext ? await getContext(req) : null;
      const allowedEntities = await resolveReadableEntities(runtimeOptions.runtime, ctx);
      const filteredBody = JSON.stringify(
        createDiscoveryManifest(runtimeOptions.runtime, {
          ...runtimeOptions,
          allowedEntities,
        }),
      );
      return new Response(isHead ? null : filteredBody, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          ...(linkHeader !== undefined ? { link: linkHeader } : {}),
          ...(getContext !== undefined
            ? {
                vary: "Cookie, Authorization",
                "cache-control": "private, no-store",
                "x-content-type-options": "nosniff",
              }
            : { "cache-control": options.cacheControl ?? DEFAULT_CACHE_CONTROL }),
        },
      });
    };
  }

  const getContext = options.getContext;
  const authLinkHeader = linkHeader ?? defaultLink;
  const unauthorizedBody = JSON.stringify({
    error: {
      code: "UNAUTHORIZED",
      message: "Authentication required",
    },
  });

  return async (req) => {
    const isHead = req?.method.toUpperCase() === "HEAD";
    const ctx = req && getContext ? await getContext(req) : null;
    if (!hasSession(ctx)) {
      return new Response(isHead ? null : unauthorizedBody, {
        status: 401,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "www-authenticate": wwwAuthenticateHeader,
          link: authLinkHeader,
          vary: "Cookie, Authorization",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }

    const responseBody = needsPerCallerAuthz
      ? JSON.stringify(
          createDiscoveryManifest(runtimeOptions.runtime, {
            ...runtimeOptions,
            allowedEntities: await resolveReadableEntities(runtimeOptions.runtime, ctx),
          }),
        )
      : body;

    return new Response(isHead ? null : responseBody, {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        link: authLinkHeader,
        vary: "Cookie, Authorization",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  };
}
