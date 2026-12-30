// 감자 프로그래머가 쓰는 코드. collect는 Claude가 읽을 파일을 만들고, post는 찾은 문제를 PR에 단다
const fs = require("fs");

const MARKER = "<!-- potato-review -->";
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

async function post({ github, context, core }) {
  const findings = (JSON.parse(process.env.OUTPUT).findings || []).slice(0, MAX_FINDINGS);
  if (findings.length === 0) {
    core.notice("심각한 문제를 찾지 못해 댓글을 달지 않았다");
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
