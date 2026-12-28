export async function fetchServerAliases({
  consoleUrl,
  adminToken,
  defaultAlias,
}) {
  const cs = (consoleUrl || "http://127.0.0.1:8001").replace(/\/+$/, "");
  const fallback = Array.from(new Set([defaultAlias || "prism-fast", "prism-fast", "prism-fake"]));

  if (!adminToken) {
    return { aliases: fallback };
  }

  try {
    const res = await fetch(`${cs}/aliases`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return { aliases: fallback };
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) {
      return { aliases: fallback };
    }
    // Expose alias names only (never leak underlying provider/model names to end users)
    const names = rows
      .map((r) => (typeof r?.alias === "string" ? r.alias.trim() : ""))
      .filter(Boolean);
    return { aliases: names.length > 0 ? names : fallback };
  } catch {
    return { aliases: fallback };
  }
}

/**
 * Fetches team monthly budget usage via gateway (/v1/key) + console-api (/teams/{id}/usage)
 * on the server side so PRISM_API_KEY and ADMIN_TOKEN are never exposed to the browser.
 */
export async function fetchServerUsage({
  gatewayUrl,
  consoleUrl,
  prismApiKey,
  adminToken,
}) {
  const gw = (gatewayUrl || "http://127.0.0.1:8002").replace(/\/+$/, "");
  const cs = (consoleUrl || "http://127.0.0.1:8001").replace(/\/+$/, "");

  if (!prismApiKey) {
    return { available: false };
  }

  try {
    const keyRes = await fetch(`${gw}/v1/key`, {
      headers: { Authorization: `Bearer ${prismApiKey}` },
      signal: AbortSignal.timeout(2500),
    });
    if (!keyRes.ok) {
      return { available: false };
    }
    const keyInfo = await keyRes.json();

    if (!adminToken) {
      return {
        available: false,
        team: keyInfo.team,
        service: keyInfo.service,
      };
    }

    const teamsRes = await fetch(`${cs}/teams`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: AbortSignal.timeout(2500),
    });
    if (!teamsRes.ok) {
      return { available: false, team: keyInfo.team, service: keyInfo.service };
    }
    const teams = await teamsRes.json();
    const matched = Array.isArray(teams)
      ? teams.find((t) => t.name === keyInfo.team)
      : null;

    if (!matched) {
      return { available: false, team: keyInfo.team, service: keyInfo.service };
    }

    const usageRes = await fetch(`${cs}/teams/${matched.id}/usage`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: AbortSignal.timeout(2500),
    });
    if (!usageRes.ok) {
      return { available: false, team: keyInfo.team, service: keyInfo.service };
    }
    const usage = await usageRes.json();

    return {
      available: true,
      team: keyInfo.team,
      service: keyInfo.service,
      month: usage.month,
      monthlyBudgetUsd: Number(usage.monthly_budget_usd),
      usedUsd: Number(usage.used_usd),
      costUsd: Number(usage.cost_usd),
      usedPercent: usage.used_percent != null ? Number(usage.used_percent) : null,
      requests: Number(usage.requests || 0),
    };
  } catch {
    return { available: false };
  }
}
