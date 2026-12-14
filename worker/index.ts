import handler from "vinext/server/fetch-handler";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { runWithConnectorBinding } from "../lib/connector-context";
import type { ConnectorBinding } from "../lib/connector-contract.mjs";

type AccessEnvironment = Cloudflare.Env & {
  TEAM_DOMAIN?: string;
  POLICY_AUD?: string;
};

const keySets = new Map<
  string,
  ReturnType<typeof createRemoteJWKSet>
>();

function getAccessToken(request: Request): string | null {
  const headerToken = request.headers.get(
    "Cf-Access-Jwt-Assertion"
  );

  if (headerToken) return headerToken;

  const cookie = request.headers
    .get("Cookie")
    ?.split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith("CF_Authorization="));

  return cookie
    ? cookie.slice("CF_Authorization=".length)
    : null;
}

async function getVerifiedEmail(
  request: Request,
  env: AccessEnvironment,
): Promise<string | null> {
  const teamDomain = env.TEAM_DOMAIN
    ?.trim()
    .replace(/\/$/, "");

  const audience = env.POLICY_AUD?.trim();
  const token = getAccessToken(request);

  if (!teamDomain || !audience || !token) {
    return null;
  }

  if (
    !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/i.test(
      teamDomain
    )
  ) {
    return null;
  }

  let keySet = keySets.get(teamDomain);

  if (!keySet) {
    keySet = createRemoteJWKSet(
      new URL(`${teamDomain}/cdn-cgi/access/certs`)
    );

    keySets.set(teamDomain, keySet);
  }

  try {
    const { payload } = await jwtVerify(token, keySet, {
      issuer: teamDomain,
      audience,
      algorithms: ["RS256"],
    });

    return typeof payload.email === "string" &&
      payload.email.length > 0
      ? payload.email
      : null;
  } catch {
    return null;
  }
}

const worker = {
  async fetch(
    request: Request,
    env: Cloudflare.Env,
    ctx: ExecutionContext<{
      CONNECTORS?: ConnectorBinding;
    }>,
  ) {
    const isDevelopment = import.meta.env.DEV;
    let securedRequest = request;
    if (isDevelopment) {
      const headers = new Headers(request.headers);

      // Nunca confiar em identificações enviadas pelo navegador.
      for (const name of [
        "oai-authenticated-user-id",
        "oai-authenticated-user-email",
        "oai-authenticated-user-full-name",
        "oai-authenticated-user-full-name-encoding",
      ]) {
        headers.delete(name);
      }

      headers.set("oai-authenticated-user-id", "estoque-chapas-local");
      headers.set("oai-authenticated-user-email", "teste@localhost.invalid");

      securedRequest = new Request(request, { headers });
    }
    if (!isDevelopment) {
      const email = await getVerifiedEmail(
        request,
        env as AccessEnvironment
      );

      if (!email) {
        return new Response("Acesso não autorizado.", {
          status: 403,
        });
      }

      const headers = new Headers(request.headers);

      for (const name of [
        "oai-authenticated-user-id",
        "oai-authenticated-user-email",
        "oai-authenticated-user-full-name",
        "oai-authenticated-user-full-name-encoding",
      ]) {
        headers.delete(name);
      }

      headers.set("oai-authenticated-user-id", email);
      headers.set("oai-authenticated-user-email", email);

      securedRequest = new Request(request, { headers });
    }

    let binding = ctx.props?.CONNECTORS;

    if (isDevelopment && !binding && env.CONNECTORS) {
      const preview = env.CONNECTORS;
      const expiresAt = Date.now() + 60_000;

      binding = {
        async getContext() {
          if (Date.now() >= expiresAt) {
            return { status: "request_context_expired" };
          }

          return preview.getContext?.() ?? {
            status: "binding_unavailable",
          };
        },

        async invoke(connectorId, actionName, args) {
          if (Date.now() >= expiresAt) {
            return {
              status: "request_context_expired",
              message:
                "This request has expired. Please try again.",
            };
          }

          return preview.invoke(connectorId, actionName, args);
        },
      };
    }

    return runWithConnectorBinding(binding, () =>
      handler.fetch(securedRequest, env, ctx)
    );
  },
};

export default worker;