/**
 * ElevenLabs agents' setup, checked when an app lists them (plan step 11, 11a). An app that allows
 * `WS /v1/convai/conversation` (an agent call) lists the agents it may start, by id, in its route's `models`: the agent's id is the
 * session's model, locked. Each agent the save newly lists is read from ElevenLabs
 * (`GET v1/convai/agents/{id}`, with the connection's key, through the vault) and must have:
 *
 * - its own auth on (`platform_settings.auth.enable_auth`): otherwise anyone who has the agent's id talks
 *   to it straight at ElevenLabs, past the gateway's checks and limits;
 * - the duration override off (`platform_settings.overrides.conversation_config_override.conversation.
 *   max_duration_seconds`): the agent's own duration is a second cap behind the gateway's. The relay also
 *   refuses the override in the client's first message.
 *
 * Saving is strict (`AGENTS.md`): an agent that fails is refused, and one whose settings can't be read is
 * a `503`, never a guess. On an account with split keys on, no save can read them (the key needs an app's
 * share): that is a `409 split_keys_unsupported`, since a retry never helps. Only what the save newly lists is read: an agent listed before, while
 * the route allowed agent calls, was checked when it was. A model not named as an agent (`agent_…`: a
 * voice model, listed for another endpoint of the route) is not one (`listedByPrefix` in `../providers/elevenlabs.ts`).
 */
import { errorFacts } from "../core/error-facts.ts";
import { GatewayError } from "../core/errors.ts";
import { log } from "../core/log.ts";
import { routeAllows, type AppConfig, type ProviderRouting } from "../contracts/app-config.ts";
import type { ProviderDescription } from "../providers/declaration.ts";
import { compiled } from "../providers/provider-endpoint.ts";
import { listedAs } from "../providers/listing.ts";
import { connectionDescription, readConnection, sealedCredentials } from "../providers/connections.ts";
import { sealedUpstreamRequest } from "../providers/route.ts";
import { vault } from "../vault/client.ts";
import { splitKeyMode } from "../vault/split-keys.ts";

/** How long reading one agent's settings may take. */
const AGENT_READ_MS = 5_000;

/** Whether a listed model is an agent: an id in ElevenLabs' own form for them, `agent_…`, priced as one. */
export function isAgent(model: string): boolean {
  return listedAs("elevenlabs", model).type === "elevenlabs-agents";
}

/** What an agent's settings say, as ElevenLabs answers them: null when both checks pass. */
export function agentSetupProblem(agent: unknown): "auth_off" | "duration_override_on" | null {
  const settings = typeof agent === "object" && agent !== null ? (agent as { platform_settings?: Record<string, unknown> }).platform_settings : undefined;
  const auth = settings?.auth as { enable_auth?: unknown } | undefined;
  if (auth?.enable_auth !== true) return "auth_off";
  const overrides = settings?.overrides as { conversation_config_override?: { conversation?: { max_duration_seconds?: unknown } } } | undefined;
  if (overrides?.conversation_config_override?.conversation?.max_duration_seconds === true) return "duration_override_on";
  return null;
}

function refused(slug: string, agent: string, message: string): GatewayError {
  return new GatewayError(400, "invalid_request", `config.routing.providers.${slug}.models: ${agent} ${message}`, undefined, { data: { slug, model: agent } });
}

/** Whether a route allows an endpoint whose models are agents (`modelListRequired`, ElevenLabs agents). */
function allowsAgents(description: ProviderDescription, route: Pick<ProviderRouting, "provider_endpoints" | "models">): boolean {
  const provider = compiled(description);
  return description.endpoints.some((declaration) => declaration.modelListRequired === true && routeAllows(route, provider.endpointOf(declaration), declaration));
}

/**
 * Checks every agent the save newly lists (`current`: the app as stored, null for a new app). A route that
 * allows agents must list them: saving the route refuses one that names the agents' endpoint and lists no
 * models (`../admin/apps.ts`), and one that names no endpoints allows agents only with a model list.
 */
export async function checkAgents(env: Env, accountId: string, config: AppConfig, current: AppConfig | null): Promise<void> {
  for (const [slug, route] of Object.entries(config.routing.providers)) {
    // With no model list, no agent can be started on the route.
    if (route.models === undefined) continue;
    const listed = [...new Set(route.models)].filter(isAgent);
    if (listed.length === 0) continue;
    const connection = await readConnection(env, accountId, slug);
    const description = connection === null ? null : connectionDescription(connection);
    // The app's own check has refused a missing connection, and one of another type has no agents.
    if (connection === null || description === null || connection.type !== "elevenlabs" || !allowsAgents(description, route)) continue;
    // An agent listed before was checked then, but only if the route allowed agents then: one listed
    // while agent calls were off was never checked.
    const before = current?.routing.providers[slug];
    const checked = new Set(before !== undefined && allowsAgents(description, before) ? (before.models ?? []) : []);
    const agents = listed.filter((model) => !checked.has(model));
    if (agents.length === 0) continue;
    if (connection.status === "disabled") throw refused(slug, agents[0]!, "can't be checked: the provider connection is disabled");
    // With split keys on, the connection's key opens only with an app's share, which a save never has, and
    // the main Worker must never see the key itself. No retry helps, so it is said plainly, never a 503. A
    // check run inside the vault is a follow-up (split keys, phase 2).
    // While the account moves to split keys the key still opens with the KEK alone (phase 4).
    if ((await splitKeyMode(env, accountId)) === "on") {
      log("info", "agent_check_split_keys", { slug });
      throw new GatewayError(
        409,
        "split_keys_unsupported",
        `config.routing.providers.${slug}.models: ElevenLabs agent checks don't work with split keys on yet, so an app can't newly list an agent while split keys are on`,
        undefined,
        { data: { slug, model: agents[0]! } },
      );
    }
    await Promise.all(
      agents.map(async (agent) => {
        let status: number;
        let body: unknown = null;
        try {
          const target = sealedUpstreamRequest(connection, description, {
            hostKey: "main",
            path: `v1/convai/agents/${encodeURIComponent(agent)}`,
            query: "",
            credentials: sealedCredentials(connection),
            client: new Headers(),
            appId: "",
            userId: null,
          });
          const response = await vault(env).call({
            url: target.url,
            method: "GET",
            headers: new Headers(target.headers),
            body: null,
            signal: AbortSignal.timeout(AGENT_READ_MS),
            deadline: Date.now() + AGENT_READ_MS,
            credentials: target.credentials,
          });
          status = response.status;
          if (response.ok) body = await response.json();
          else await response.body?.cancel().catch(() => undefined);
        } catch (error) {
          log("warn", "agent_check_unreachable", { slug, error: errorFacts(error) });
          status = 0;
        }
        if (status === 404) throw refused(slug, agent, "is not an agent this ElevenLabs key can reach");
        if (status === 401 || status === 403) throw refused(slug, agent, "can't be checked: ElevenLabs refused the connection's key for reading agents");
        if (status !== 200) {
          log("warn", "agent_check_unavailable", { slug, status });
          throw new GatewayError(503, "service_unavailable", `config.routing.providers.${slug}.models: ${agent}'s settings could not be read from ElevenLabs; try again`);
        }
        const problem = agentSetupProblem(body);
        if (problem === "auth_off") throw refused(slug, agent, "has its own authentication off: turn it on in the agent's security settings, so only the gateway can start it");
        if (problem === "duration_override_on") throw refused(slug, agent, "lets a client override its maximum duration: turn that override off in the agent's security settings");
      }),
    );
  }
}
