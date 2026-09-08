import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RepoReport } from "../shared/types.ts";
import { PROVIDER_PRESETS } from "../shared/types.ts";
import { ConfigValidationError, loadConfig, saveConfig, suggestedRoots } from "./config.ts";
import { collectIdentities, collectWork, findRepos, scanRepo } from "./git.ts";
import {
  createRequestToken,
  HttpError,
  protectMutation,
  readJson,
  setSecurityHeaders,
} from "./http-security.ts";
import { DefaultOrchestrationApi } from "./orchestration/default-api.ts";
import { EventBuffer } from "./orchestration/events.ts";
import { routeOrchestrationRequest } from "./orchestration/router.ts";
import { hasCredentials, listModels, ProviderError, resolveProvider } from "./providers.ts";
import { buildDigest, estimateTokens, streamReport } from "./report.ts";
import {
  configRequestSchema,
  identitiesRequestSchema,
  modelsRequestSchema,
  rangeRequestSchema,
  reposRangeRequestSchema,
} from "./request-schemas.ts";

// Node loads .env natively (>=20.6) - no dotenv dependency needed.
if (process.env.NEOGENT_SKIP_ENV_FILE !== "1") {
  try {
    process.loadEnvFile?.(path.join(process.cwd(), ".env"));
  } catch {
    // no .env file - the key may still come from the shell environment
  }
}

const PORT = Number(process.env.PORT) || 3737;
const DIST = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "dist", "web");
const isProduction = process.env.NODE_ENV === "production";
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
const requestToken = createRequestToken();
const orchestrationEvents = new EventBuffer();
const orchestrationApi = await DefaultOrchestrationApi.create(
  orchestrationEvents,
  process.env.NEOGENT_STATE_DIR,
);

function json(res: ServerResponse, data: unknown, status = 200): void {
  const payload = JSON.stringify(data);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(payload);
}

/** Repos the user selected, resolved against what is actually on disk. */
async function selectedRepos(paths: string[]): Promise<string[]> {
  const config = await loadConfig();
  const available = new Set(await findRepos(config.roots, config.scanDepth, config.excludeRepos));
  return paths.filter((p) => available.has(p));
}

const routes: Record<string, Handler> = {
  "GET /api/state": async (_req, res) => {
    const config = await loadConfig();
    const provider = resolveProvider(config);
    json(res, {
      config,
      suggestedRoots: suggestedRoots(),
      hasApiKey: hasCredentials(provider),
      apiKeyEnv: provider.apiKeyEnv,
      providerLabel: provider.preset.label,
      configured: config.roots.length > 0 && config.emails.length > 0,
      requestToken,
    });
  },

  "POST /api/models": async (req, res) => {
    // Applies the incoming settings without saving them, so the model list can
    // be fetched while the user is still choosing a provider.
    const incoming = await readJson(req, modelsRequestSchema);
    const current = await loadConfig();
    const draft = modelDraft(current, incoming);
    try {
      json(res, { models: await listModels(draft) });
    } catch (error) {
      json(res, { error: publicProviderMessage(error, "Unable to list models.") }, 400);
    }
  },

  "POST /api/config": async (req, res) => {
    json(res, await saveConfig(await readJson(req, configRequestSchema)));
  },

  "POST /api/identities": async (req, res) => {
    const { roots, scanDepth } = await readJson(req, identitiesRequestSchema);
    const repos = await findRepos(roots, scanDepth || 2, []);
    const identities = await collectIdentities(repos, "1 year ago");
    json(res, { repos: repos.map((p) => ({ path: p, name: path.basename(p) })), identities });
  },

  "POST /api/scan": async (req, res) => {
    const { since, until } = await readJson(req, rangeRequestSchema);
    const config = await loadConfig();
    const repos = await findRepos(config.roots, config.scanDepth, config.excludeRepos);
    const scans = await Promise.all(
      repos.map((repo) => scanRepo(repo, config.emails, since, until, config.allBranches)),
    );
    json(
      res,
      scans.sort((a, b) => b.mine - a.mine),
    );
  },

  "POST /api/preview": async (req, res) => {
    const { repos, since, until } = await readJson(req, reposRangeRequestSchema);
    const config = await loadConfig();
    const allowed = await selectedRepos(repos);
    const reports: RepoReport[] = [];
    for (const repo of allowed) {
      reports.push(
        await collectWork(
          repo,
          config.emails,
          since,
          until,
          config.excludePaths,
          config.allBranches,
        ),
      );
    }
    const digest = buildDigest(reports, since, until);
    json(res, { repos: reports, digest, estimatedTokens: estimateTokens(digest) });
  },

  "POST /api/report": async (req, res) => {
    const { repos, since, until } = await readJson(req, reposRangeRequestSchema);
    const config = await loadConfig();

    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });
    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      const allowed = await selectedRepos(repos);
      const reports: RepoReport[] = [];
      for (const repo of allowed) {
        send("progress", { repo: path.basename(repo) });
        reports.push(
          await collectWork(
            repo,
            config.emails,
            since,
            until,
            config.excludePaths,
            config.allBranches,
          ),
        );
      }
      send("progress", { repo: null });
      for await (const chunk of streamReport(reports, since, until, config)) {
        send("text", chunk);
      }
      send("done", {});
    } catch (error) {
      send("error", {
        message: publicProviderMessage(error, "Unable to generate report."),
        missingKey: error instanceof ProviderError && error.missingKey,
      });
    } finally {
      res.end();
    }
  },
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
};

async function serveStatic(pathname: string, res: ServerResponse): Promise<void> {
  if (!isProduction) {
    json(res, { error: "In dev mode the UI is served by Vite on http://localhost:5273" }, 404);
    return;
  }
  // Resolve inside DIST and verify - a crafted path must not escape the build dir.
  const target = path.resolve(DIST, `.${pathname === "/" ? "/index.html" : pathname}`);
  const safe =
    target === DIST || target.startsWith(`${DIST}${path.sep}`)
      ? target
      : path.join(DIST, "index.html");
  try {
    const file = await readFile(safe);
    res.writeHead(200, { "content-type": MIME[path.extname(safe)] ?? "application/octet-stream" });
    res.end(file);
  } catch {
    try {
      res.writeHead(200, { "content-type": MIME[".html"] ?? "text/html; charset=utf-8" });
      res.end(await readFile(path.join(DIST, "index.html")));
    } catch {
      json(res, { error: "UI not built. Run `npm run build` first, or use `npm run dev`." }, 404);
    }
  }
}

export const server = createServer(async (req, res) => {
  setSecurityHeaders(res);
  try {
    validateRequestHost(req);
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    const handler = routes[`${req.method} ${pathname}`];
    if (handler) {
      if (req.method === "POST") protectMutation(req, requestToken);
      await handler(req, res);
    } else {
      if (req.method === "POST") protectMutation(req, requestToken);
      const handled = await routeOrchestrationRequest(
        req,
        res,
        orchestrationApi,
        orchestrationEvents,
      );
      if (!handled) await serveStatic(pathname, res);
    }
  } catch (error) {
    if (!res.headersSent) {
      if (error instanceof HttpError) json(res, { error: error.publicMessage }, error.status);
      else if (error instanceof ConfigValidationError) {
        json(res, { error: error.publicMessage }, 400);
      } else json(res, { error: "Internal server error." }, 500);
    } else res.end();
  }
});
server.on("close", () => void orchestrationApi.close());

function validateRequestHost(req: IncomingMessage): void {
  const host = req.headers.host;
  if (!host) throw new HttpError(400, "Invalid Host header.");

  let parsed: URL;
  try {
    parsed = new URL(`http://${host}`);
  } catch {
    throw new HttpError(400, "Invalid Host header.");
  }
  if (!LOOPBACK_HOSTNAMES.has(parsed.hostname)) {
    throw new HttpError(403, "Request host is not allowed.");
  }
}

function modelDraft(
  current: Awaited<ReturnType<typeof loadConfig>>,
  incoming: { provider: string; baseUrl?: string },
) {
  if (incoming.provider === "custom") {
    const savedBaseUrl = current.baseUrl.replace(/\/+$/, "");
    const requestedBaseUrl = incoming.baseUrl?.replace(/\/+$/, "") ?? "";
    if (current.provider !== "custom" || !savedBaseUrl || requestedBaseUrl !== savedBaseUrl) {
      throw new HttpError(400, "Save custom provider settings before fetching models.");
    }
    return current;
  }
  const preset = PROVIDER_PRESETS.find((candidate) => candidate.id === incoming.provider);
  if (!preset) throw new HttpError(400, "Unknown provider.");
  return { ...current, provider: preset.id, baseUrl: "" };
}

function publicProviderMessage(error: unknown, fallback: string): string {
  return error instanceof ProviderError || error instanceof HttpError ? error.message : fallback;
}

if (process.env.NEOGENT_NO_LISTEN !== "1") {
  server.listen(PORT, "127.0.0.1", () => {
    const where = isProduction ? `http://localhost:${PORT}` : "http://localhost:5273";
    console.log(`neogent ready - open ${where}`);
  });
}
