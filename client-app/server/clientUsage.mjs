async function fetchKeyAllowedAliases({ gatewayUrl, consoleUrl, prismApiKey, adminToken }) {
  if (!gatewayUrl || !prismApiKey || !adminToken) return null;
  const gw = gatewayUrl.replace(/\/+$/, "");
  const cs = consoleUrl.replace(/\/+$/, "");

  try {
    const keyRes = await fetch(`${gw}/v1/key`, {
      headers: { Authorization: `Bearer ${prismApiKey}` },
      signal: AbortSignal.timeout(2000),
    });
    if (!keyRes.ok) return null;
    const keyInfo = await keyRes.json();
    if (!keyInfo?.team || !keyInfo?.service) return null;

    const teamsRes = await fetch(`${cs}/teams`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: AbortSignal.timeout(2000),
    });
    if (!teamsRes.ok) return null;
    const teams = await teamsRes.json();
    const matchedTeam = Array.isArray(teams)
      ? teams.find((t) => t?.name === keyInfo.team)
      : null;
    if (!matchedTeam) return null;

    const keysRes = await fetch(`${cs}/teams/${matchedTeam.id}/keys`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: AbortSignal.timeout(2000),
    });
    if (!keysRes.ok) return null;
    const keys = await keysRes.json();
    const matchedKey = Array.isArray(keys)
      ? keys.find((k) => k?.name === keyInfo.service && k?.status === "사용 중") ||
        keys.find((k) => k?.name === keyInfo.service)
      : null;

    if (!matchedKey || !Array.isArray(matchedKey.allowed_aliases)) {
      return null; // null means all registered aliases are allowed
    }
    return new Set(
      matchedKey.allowed_aliases
        .map((a) => (typeof a === "string" ? a.trim() : ""))
        .filter(Boolean),
    );
  } catch {
    return null;
  }
}

export async function fetchServerAliases({
  consoleUrl,
  gatewayUrl,
  prismApiKey,
  adminToken,
}) {
  const cs = (consoleUrl || "http://127.0.0.1:8001").replace(/\/+$/, "");

  if (!adminToken) {
    return { aliases: [], status: "unreachable" };
  }

  try {
    const res = await fetch(`${cs}/aliases`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) {
      return { aliases: [], status: "unreachable" };
    }
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0) {
      return { aliases: [], status: "empty" };
    }
    // Expose alias names only (never leak underlying provider/model names to end users)
    let names = Array.from(
      new Set(
        rows
          .map((r) => (typeof r?.alias === "string" ? r.alias.trim() : ""))
          .filter(Boolean),
      ),
    );
    if (names.length === 0) {
      return { aliases: [], status: "empty" };
    }

    const allowedSet = await fetchKeyAllowedAliases({
      gatewayUrl,
      consoleUrl: cs,
      prismApiKey,
      adminToken,
    });
    if (allowedSet) {
      names = names.filter((alias) => allowedSet.has(alias));
    }

    // prism-fast와 prism-smart가 모두 제공·허용될 때만 자동 난이도 라우팅(prism-auto)을 활성화한다
    const canAuto =
      names.includes("prism-fast") &&
      names.includes("prism-smart") &&
      (!allowedSet || allowedSet.has("prism-auto"));
    if (canAuto && !names.includes("prism-auto")) {
      names = ["prism-auto", ...names];
    }

    return names.length > 0
      ? { aliases: names, status: "ok" }
      : { aliases: [], status: "empty" };
  } catch {
    return { aliases: [], status: "unreachable" };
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
