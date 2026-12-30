// 감자 프로그래머가 쓰는 코드. collect는 Claude가 읽을 파일을 만들고, post는 찾은 문제를 PR에 단다
const fs = require("fs");

const MARKER = "<!-- potato-review -->";
const CLEAN_MARKER = "<!-- potato-review-clean -->";
const MAX_FINDINGS = 10;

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
      ? "🥔 감자 프로그래머가 다시 읽었어요. 새로 찾은 심각한 문제는 없어요. 전에 단 댓글이 해결됐는지는 따로 확인해 주세요."
      : "🥔 감자 프로그래머가 읽었어요. 심각한 문제는 찾지 못했어요.",
    `<sub>${pr.head.sha.slice(0, 7)} 커밋까지 봤어요. Claude가 읽은 결과라 놓친 문제가 있을 수 있어요.</sub>`,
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
  const findings = (JSON.parse(process.env.OUTPUT).findings || []).slice(0, MAX_FINDINGS);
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
    const text = `**🚨 ${f.title}**\n\n${f.problem}\n\n**이렇게 고쳐 보세요:** ${f.fix}`;
    if (lines.get(f.path)?.has(f.line)) {
      comments.push({ path: f.path, line: f.line, side: "RIGHT", body: `${MARKER}\n${text}` });
    } else {
      rest.push(`\`${f.path}:${f.line}\`\n\n${text}`);
    }
  }

  const body = [
    MARKER,
    `🥔 감자 프로그래머가 합치기 전에 볼 문제를 ${findings.length}개 찾았어요.`,
    ...rest,
    "<sub>Claude가 쓴 리뷰라 틀릴 수 있어요. 괜찮은 코드라면 답글로 이유를 남겨 주세요. 다음 리뷰 때 참고해요.</sub>",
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
