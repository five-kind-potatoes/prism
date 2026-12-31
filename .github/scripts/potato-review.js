// 감자 프로그래머가 쓰는 코드. collect는 Claude가 읽을 파일을 만들고, post는 찾은 문제를 PR에 단다
// findMigrationProblems는 DB 변경 파일의 번호를 최신 dev와 비교하고, postMigrationProblems는 그 결과를 PR에 단다
const fs = require("fs");

const MARKER = "<!-- potato-review -->";
const CLEAN_MARKER = "<!-- potato-review-clean -->";
const MIGRATION_MARKER = "<!-- potato-review-migration -->";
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

// 커밋마다 댓글이 쌓이지 않게 PR에 marker마다 하나만 두고 내용을 고친다
async function upsertComment({ github, context, core, number, marker, body, onlyUpdate = false }) {
  const issue = { ...context.repo, issue_number: number };
  const comments = await github.paginate(github.rest.issues.listComments, { ...issue, per_page: 100 });
  const mine = comments.filter((c) => c.user?.type === "Bot" && c.body?.includes(marker)).pop();
  if (!mine && onlyUpdate) return;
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

// 문제가 없었다고 알린다
async function postClean({ github, context, core }) {
  const pr = context.payload.pull_request;
  // 전에 지적한 문제는 다시 찾지 않으므로, 그런 PR에는 문제가 없다고 말하면 안 된다
  const reviews = await github.paginate(github.rest.pulls.listReviews, { ...target(context), per_page: 100 });
  const found = reviews.some((r) => r.body?.includes(MARKER));
  // DB 변경 번호를 검사하지 못했으면 비어 있다. 그때는 번호 이야기를 하지 않는다
  const migration = JSON.parse(process.env.MIGRATIONS || "[]")[0];

  let line = CLEAN_LINES[parseInt(pr.head.sha.slice(0, 6), 16) % CLEAN_LINES.length];
  if (found) line = "또 읽었다... 새로 나온 심각한 문제는 없다. 전에 말한 건 고쳤는지 직접 확인해라.";
  if (migration?.problems.length) line = "코드는 다 읽었다. 근데 DB 변경 파일 번호가 걸린다. 따로 단 댓글부터 봐라.";
  else if (migration?.added) line += " DB 변경 번호도 최신 dev랑 맞춰 봤는데 안 겹친다.";

  const body = [
    CLEAN_MARKER,
    `🥔 ${line}`,
    `<sub>${pr.head.sha.slice(0, 7)} 커밋까지 봤다. Claude가 읽은 거라 놓친 게 있을 수 있다.</sub>`,
  ].join("\n\n");
  await upsertComment({ github, context, core, number: pr.number, marker: CLEAN_MARKER, body });
}

const MIGRATION_DIR = "db/migrations/";
const migrationName = (path) => (path?.startsWith(MIGRATION_DIR) && path.endsWith(".sql") ? path.slice(MIGRATION_DIR.length) : null);
const migrationNumber = (name) => (/^\d+_/.test(name) ? parseInt(name, 10) : null);
const pad = (number) => String(number).padStart(5, "0");

// PR이 새로 넣는 DB 변경 파일의 이름
function addedMigrations(files) {
  return files.filter((f) => ["added", "renamed", "copied"].includes(f.status)).map((f) => migrationName(f.filename)).filter(Boolean);
}

// goose는 번호가 겹치거나, 이미 실행한 번호보다 낮은 파일이 끼어들거나, 번호가 없는 파일이 있으면 하나도 실행하지 않고 멈춘다
// devNames: 최신 dev에 있는 파일 이름, others: 열려 있는 다른 PR의 [{ number, names }]
function checkMigrations({ files, devNames, others }) {
  const problems = [];
  const added = addedMigrations(files).filter((name) => !devNames.includes(name));
  const last = Math.max(0, ...devNames.map(migrationNumber));
  const next = `dev의 마지막 번호가 ${pad(last)}이다. 이 PR 파일은 ${pad(last + 1)}부터 차례로 매겨라.`;

  for (const file of files) {
    const before = migrationName(file.status === "renamed" ? file.previous_filename : file.filename);
    if (!["modified", "changed", "removed", "renamed"].includes(file.status) || !devNames.includes(before)) continue;
    problems.push(`\`${before}\`: 이미 dev에 있는 파일이다. 벌써 실행한 DB에서는 고쳐도 다시 안 돈다. 원래대로 돌려놓고, 바꿀 내용은 새 파일로 추가해라.`);
  }

  added.forEach((name, index) => {
    const number = migrationNumber(name);
    if (number === null) {
      problems.push(`\`${name}\`: 앞에 번호가 없다. 이러면 goose가 멈춰서 DB 변경이 하나도 안 돈다. ${next}`);
      return;
    }
    const inDev = devNames.find((n) => migrationNumber(n) === number);
    const inPr = added.slice(0, index).find((n) => migrationNumber(n) === number);
    if (inDev) {
      problems.push(`\`${name}\`: dev의 \`${inDev}\`랑 번호가 겹친다. 합치면 goose가 멈춰서 배포가 안 된다. ${next}`);
    } else if (inPr) {
      problems.push(`\`${name}\`: 같은 PR의 \`${inPr}\`랑 번호가 겹친다. 하나는 번호를 바꿔라.`);
    } else if (number <= last) {
      problems.push(`\`${name}\`: dev의 마지막 번호 ${pad(last)}보다 낮다. ${pad(last)}까지 이미 실행한 DB에서는 goose가 멈춘다. ${next}`);
    } else {
      for (const other of others) {
        const same = other.names.find((n) => migrationNumber(n) === number);
        // 두 PR에 같은 파일이 있으면(브랜치를 이어서 만든 경우) 겹치는 것이 아니다
        if (same && same !== name) {
          problems.push(`\`${name}\`: 아직 안 합친 #${other.number}의 \`${same}\`랑 번호가 겹친다. 나중에 합치는 쪽이 번호를 바꿔라.`);
        }
      }
    }
  });
  return { added: added.length, problems };
}

// PR 이벤트면 그 PR만, dev에 새 DB 변경이 합쳐졌으면 열려 있는 PR을 모두 다시 본다
async function findMigrationProblems({ github, context }) {
  const event = context.payload.pull_request;
  const { data } = await github.rest.repos.getContent({ ...context.repo, path: "db/migrations", ref: "dev" });
  const devNames = data.map((f) => migrationName(f.path)).filter((name) => name && migrationNumber(name) !== null);

  const open = await github.paginate(github.rest.pulls.list, { ...context.repo, state: "open", base: "dev", per_page: 100 });
  const pulls = [];
  for (const pr of open) {
    const files = await github.paginate(github.rest.pulls.listFiles, { ...context.repo, pull_number: pr.number, per_page: 100 });
    pulls.push({ number: pr.number, skip: pr.draft || pr.head.repo?.full_name !== pr.base.repo.full_name, files, names: addedMigrations(files) });
  }
  return pulls
    .filter((pr) => (event ? pr.number === event.number : !pr.skip))
    .map((pr) => ({
      number: pr.number,
      ...checkMigrations({ files: pr.files, devNames, others: pulls.filter((other) => other.number !== pr.number) }),
    }));
}

async function postMigrationProblems({ github, context, core }) {
  for (const { number, problems } of JSON.parse(process.env.MIGRATIONS)) {
    const body = problems.length
      ? [
          MIGRATION_MARKER,
          "🥔 하... DB 변경 파일 번호 좀 봐라. 합치기 전에 고쳐야 나도 잔다.",
          problems.map((p) => `- 🚨 ${p}`).join("\n"),
          "<sub>최신 dev, 열려 있는 다른 PR과 비교한 결과다. 고쳐서 올리면 이 댓글도 바뀐다.</sub>",
        ]
      : [MIGRATION_MARKER, "🥔 DB 변경 파일 번호 다시 봤다. 이제 걸리는 거 없다. 하나 줄었네... 커피나 마셔야지."];
    // 문제가 없으면 새로 달지 않고, 전에 단 댓글이 있을 때만 고친다
    await upsertComment({
      github, context, core, number, marker: MIGRATION_MARKER, body: body.join("\n\n"), onlyUpdate: problems.length === 0,
    });
  }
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

module.exports = { collect, post, readPatch, checkMigrations, findMigrationProblems, postMigrationProblems };
