// 감자 프로그래머가 쓰는 코드. collect는 Claude가 읽을 파일을 만들고, post는 찾은 문제를 PR에 단다
const fs = require("fs");

const MARKER = "<!-- potato-review -->";
const CLEAN_MARKER = "<!-- potato-review-clean -->";
const MAX_FINDINGS = 10;

// 감자 프로그래머는 밤샘에 찌든 개발자다. 문제가 없을 때 이 중 하나를 말한다
const CLEAN_LINES = [
  "하... 다 읽었다. 문제 없으니 다음 PR 가져와라.",
  "에너지 음료 세 캔 마시고 봤는데 심각한 문제는 없다. 다음 PR.",
  "눈이 침침해서 두 번 봤다. 문제 없다. 다음 거 가져와.",
  "이 시간에 멀쩡한 코드라니... 고맙다. 문제 없으니 다음 PR 가져와라.",
  "문제 없음. 나 좀 자도 되냐? ...안 되겠지. 다음 PR 가져와라.",
];

// patch(바뀐 부분)를 한 줄씩 나누고, 바뀐 뒤 파일의 줄 번호를 붙인다. 지워진 줄은 번호가 없다
function readPatch(patch) {
  const rows = [];
  let next = 0;
  for (const text of patch.split("\n")) {
    const header = text.match(/^@@ -\d+(?:,\d+)? \+(\d+)/);
    if (header) {
      next = Number(header[1]);
      rows.push({ text });
    } else if (text.startsWith("-") || text.startsWith("\\")) {
      rows.push({ text });
    } else {
      rows.push({ line: next, text });
      next += 1;
    }
  }
  return rows;
}

function target(context) {
  return { ...context.repo, pull_number: context.payload.pull_request.number };
}

async function collect({ github, context }) {
  const pr = context.payload.pull_request;
  const files = await github.paginate(github.rest.pulls.listFiles, { ...target(context), per_page: 100 });
  const comments = await github.paginate(github.rest.pulls.listReviewComments, { ...target(context), per_page: 100 });

  const reviews = await github.paginate(github.rest.pulls.listReviews, { ...target(context), per_page: 100 });

  const out = [`# ${pr.title}`, "", pr.body || "(설명 없음)", "", "# 전에 단 댓글"];
  const mine = comments.filter((c) => c.body.includes(MARKER));
  // 줄에 달지 못한 문제는 리뷰 본문에 있으므로 함께 넘긴다
  const mineReviews = reviews.filter((r) => r.body?.includes(MARKER));
  if (mine.length + mineReviews.length === 0) out.push("(없음)");
  for (const r of mineReviews) out.push("", r.body.replace(MARKER, "").trim());
  for (const c of mine) {
    out.push("", `## ${c.path}:${c.line ?? c.original_line}`, c.body.replace(MARKER, "").trim());
    for (const reply of comments.filter((r) => r.in_reply_to_id === c.id)) {
      out.push(`- ${reply.user?.login}의 답글: ${reply.body}`);
    }
  }

  out.push("", "# 바뀐 코드");
  for (const file of files) {
    out.push("", `## ${file.filename} (${file.status})`);
    if (!file.patch) {
      out.push("(너무 크거나 글이 아닌 파일이라 바뀐 부분이 없음. 필요하면 파일을 직접 열어 본다)");
      continue;
    }
    for (const row of readPatch(file.patch)) out.push(`${String(row.line ?? "").padStart(5)} ${row.text}`);
  }
  fs.mkdirSync("/tmp/potato", { recursive: true });
  fs.writeFileSync("/tmp/potato/pr.md", out.join("\n"));
}

// 문제가 없었다고 알린다. 커밋마다 댓글이 쌓이지 않게 PR에 하나만 두고 내용을 고친다
async function postClean({ github, context, core }) {
  const pr = context.payload.pull_request;
  const issue = { ...context.repo, issue_number: pr.number };
  // 전에 지적한 문제는 다시 찾지 않으므로, 그런 PR에는 문제가 없다고 말하면 안 된다
  const reviews = await github.paginate(github.rest.pulls.listReviews, { ...target(context), per_page: 100 });
  const found = reviews.some((r) => r.body?.includes(MARKER));
  const body = [
    CLEAN_MARKER,
    found
      ? "🥔 또 읽었다... 새로 나온 심각한 문제는 없다. 전에 말한 건 고쳤는지 직접 확인해라."
      : `🥔 ${CLEAN_LINES[parseInt(pr.head.sha.slice(0, 6), 16) % CLEAN_LINES.length]}`,
    `<sub>${pr.head.sha.slice(0, 7)} 커밋까지 봤다. Claude가 읽은 거라 놓친 게 있을 수 있다.</sub>`,
  ].join("\n\n");

  const comments = await github.paginate(github.rest.issues.listComments, { ...issue, per_page: 100 });
  const mine = comments.find((c) => c.user?.type === "Bot" && c.body?.includes(CLEAN_MARKER));
  if (mine) {
    try {
      await github.rest.issues.updateComment({ ...context.repo, comment_id: mine.id, body });
      return;
    } catch (error) {
      // 다른 봇 계정으로 단 댓글은 고칠 수 없다. 그때는 새로 단다
      core.notice(`전에 단 댓글을 고치지 못해 새로 단다: ${error.message}`);
    }
  }
  await github.rest.issues.createComment({ ...issue, body });
}

async function post({ github, context, core }) {
  // Claude가 쓰다가 스스로 문제가 아니라고 본 것(certain: false)은 달지 않는다
  const findings = (JSON.parse(process.env.OUTPUT).findings || []).filter((f) => f.certain !== false).slice(0, MAX_FINDINGS);
  if (findings.length === 0) {
    await postClean({ github, context, core });
    return;
  }

  // GitHub은 PR에서 바뀐 부분에만 줄 댓글을 받는다. 나머지는 리뷰 본문에 적는다
  const files = await github.paginate(github.rest.pulls.listFiles, { ...target(context), per_page: 100 });
  const lines = new Map(files.map((f) => [f.filename, new Set(readPatch(f.patch || "").map((r) => r.line))]));

  const comments = [];
  const rest = [];
  for (const f of findings) {
    const text = `**🚨 ${f.title}**\n\n${f.problem}\n\n**이렇게 고쳐라:** ${f.fix}`;
    if (lines.get(f.path)?.has(f.line)) {
      comments.push({ path: f.path, line: f.line, side: "RIGHT", body: `${MARKER}\n${text}` });
    } else {
      rest.push(`\`${f.path}:${f.line}\`\n\n${text}`);
    }
  }

  const body = [
    MARKER,
    `🥔 하... 자려고 했는데 문제가 ${findings.length}개 나왔다. 합치기 전에 봐라.`,
    ...rest,
    "<sub>Claude가 쓴 리뷰라 틀릴 수 있다. 괜찮은 코드면 답글로 이유를 남겨라. 다음에 참고한다.</sub>",
  ].join("\n\n");

  await github.rest.pulls.createReview({
    ...target(context),
    commit_id: context.payload.pull_request.head.sha,
    event: "COMMENT",
    body,
    comments,
  });
}

module.exports = { collect, post, readPatch };
