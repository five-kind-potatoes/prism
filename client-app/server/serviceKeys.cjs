// 챗봇마다 다른 Prism 키를 쓴다. 그래야 콘솔에서 챗봇별 비용이 나뉘고, 한 팀의 예산이 끝나도 다른 챗봇은 답한다.
// 화면은 어느 챗봇인지만 헤더로 알리고, 키는 서버(또는 데스크톱 앱의 main 프로세스)가 붙인다.
// 데스크톱 앱도 읽도록 CommonJS로 둔다.
const SERVICE_HEADER = "x-app-service";

// [환경 변수, db/dev-seed.sql의 로컬 테스트용 키]. 이름은 src/lib/chatbots.ts의 id와 같아야 한다
const SERVICES = new Map([
  ["general", ["PRISM_API_KEY", "prism-local-general"]],
  ["hr-leave", ["PRISM_KEY_HR_LEAVE", "prism-local-hr-leave"]],
  ["mkt-copy", ["PRISM_KEY_MKT_COPY", "prism-local-mkt-copy"]],
  ["it-helpdesk", ["PRISM_KEY_IT_HELPDESK", "prism-local-it-helpdesk"]],
  ["sec-policy", ["PRISM_KEY_SEC_POLICY", "prism-local-sec-policy"]],
]);

/** 서비스를 알리지 않으면 범용 채팅의 키를 쓴다. 모르는 서비스면 undefined이고, 키 없이 보내므로 gateway가 401로 거부한다 */
function prismKeyFor(service, env = process.env) {
  const found = SERVICES.get(service || "general");
  return found && (env[found[0]] || found[1]);
}

module.exports = { SERVICE_HEADER, prismKeyFor };
