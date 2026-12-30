// 이 챗봇의 Prism 키로 쓸 수 있는 모델 별칭을 gateway에서 읽는다. 관리자 권한은 필요 없다.
// 데스크톱 앱도 읽도록 CommonJS로 둔다.
async function fetchAliases(gatewayUrl, prismApiKey) {
  try {
    const res = await fetch(`${gatewayUrl}/v1/models`, {
      headers: { Authorization: `Bearer ${prismApiKey}` },
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return { aliases: [], status: "unreachable" };
    const aliases = (await res.json()).data.map((model) => model.id);
    return { aliases, status: aliases.length > 0 ? "ok" : "empty" };
  } catch {
    return { aliases: [], status: "unreachable" };
  }
}

module.exports = { fetchAliases };
