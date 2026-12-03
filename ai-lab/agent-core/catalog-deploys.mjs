// Catalog Watch's Deploys check: is a backend behind main in a way that
// matters? The same agent-core/ and api/ run on Vercel, which deploys every
// push, and on Cloud Run, an image built by hand that no push updates, so it
// drifts without a sound. Each one's GET /api/agent says which commit it runs
// (version.mjs); GitHub's compare API says which files changed on main since,
// and only the files that backend serves count: a Review Radar snapshot, a
// Hangman fix or, for Cloud Run, the Angular front end are not drift.
//
// GET only: the two backends, and the GitHub REST API (with GITHUB_TOKEN
// when set, which needs only contents: read; anonymously otherwise). Only
// Catalog Watch imports this; the server never does.
//
// A backend that does not answer, or a GitHub call that fails, is an error
// (the check could not run), never drift: a cold start or an outage must
// neither open the issue nor close it.

/** What each backend serves, as repo paths. Vercel builds the whole project,
 *  so anything under ai-lab/ counts (a lag there is a failed or skipped
 *  deploy). Cloud Run's image is the Dockerfile's: agent-core/, api/,
 *  server.mjs and the installed packages. */
export function servedByVercel(path) {
  return String(path ?? '').startsWith('ai-lab/');
}

const IMAGE_FILES = new Set([
  'ai-lab/server.mjs', 'ai-lab/package.json', 'ai-lab/package-lock.json', 'ai-lab/Dockerfile', 'ai-lab/.dockerignore',
]);

/** Files the image carries (the Dockerfile copies agent-core/ whole) that
 *  server.mjs never loads, and why. Tests (*.test.mjs) are left out by name.
 *  catalog-watch.test.mjs checks this list against the import graph from
 *  server.mjs, so a module the server starts to use can't hide here. */
export const NOT_SERVED = Object.freeze({
  'ai-lab/agent-core/catalog-deploys.mjs': 'Catalog Watch: this check',
  'ai-lab/agent-core/catalog-issue.mjs': 'Catalog Watch: the issue sync',
  'ai-lab/agent-core/catalog-watch.json': 'Catalog Watch: the description stamps',
  'ai-lab/agent-core/catalog-watch.mjs': 'Catalog Watch: the checks',
  'ai-lab/agent-core/trapcapture.mjs': 'Ran and Lied capture, run offline by scripts/trap-snapshot.mjs; the server reads only the committed snapshot',
});

export function servedByCloudRun(path) {
  const p = String(path ?? '');
  if (IMAGE_FILES.has(p)) return true;
  if (!/^ai-lab\/(?:agent-core|api)\//.test(p)) return false;
  return !p.endsWith('.test.mjs') && !Object.hasOwn(NOT_SERVED, p);
}

// The image tag is John's to pick (the next vN), so the fix names it vN. The
// image path is read from the running service rather than written here: it
// would publish the Google Cloud project id in a public repo and its issues.
const REGISTRY_STEP = `R=$(gcloud run services describe ai-lab-agent --region us-central1 --format='value(spec.template.spec.containers[0].image)') && R=\${R%:*}`;
const IMAGE = '"$R:vN"';

/** The Cloud Run redeploy, the same steps as the README's Deploy block. Two
 *  clean exports of origin/main: `git archive` writes the commit into
 *  build-info.json (a plain directory upload would report none), and the
 *  tests run in the second one so nothing they leave behind is uploaded.
 *  Nothing is built unless they pass. */
export const CLOUD_RUN_REDEPLOY = 'redeploy from main, vN being the next image tag (README, Deploy): '
  + '`cd "$(git rev-parse --show-toplevel)" && git fetch origin && B=$(mktemp -d) && T=$(mktemp -d) && git archive origin/main ai-lab | tar -x -C "$B" && git archive origin/main ai-lab | tar -x -C "$T"`, '
  + 'then `(cd "$T/ai-lab" && npm ci && npm run test:server)`, '
  + `then \`${REGISTRY_STEP}\` (the image path the service runs now, without its tag), `
  + `and only if those tests pass, \`gcloud builds submit "$B/ai-lab" --tag ${IMAGE}\` `
  + `and then \`gcloud run deploy ai-lab-agent --image ${IMAGE} --region us-central1\``;

const sha7 = (sha) => sha.slice(0, 7);

/** The two backends. `fix` gives the fix for each kind of finding. */
export const BACKENDS = Object.freeze([
  Object.freeze({
    name: 'Vercel',
    url: 'https://ai-lab-psi-drab.vercel.app/api/agent',
    serves: servedByVercel,
    // A push starts a build: a lag of a few minutes is a deploy in progress.
    deploysOnPush: true,
    fix: {
      unreported: 'redeploy main on Vercel; if it still reports no commit, turn on "Automatically expose System Environment Variables" in the Vercel project settings (it sets VERCEL_GIT_COMMIT_SHA)',
      behind: (commit) => `check the Vercel deployment for ${sha7(commit)} and the ones after it: a failed or skipped build left production there; redeploy main once it builds`,
      offMain: () => 'redeploy main on Vercel: production should run main, not a branch or an unpushed commit',
    },
  }),
  Object.freeze({
    name: 'Cloud Run',
    url: 'https://ai-lab-agent-ihnb3flw5a-uc.a.run.app/api/agent',
    serves: servedByCloudRun,
    deploysOnPush: false,
    fix: { unreported: CLOUD_RUN_REDEPLOY, behind: () => CLOUD_RUN_REDEPLOY, offMain: () => CLOUD_RUN_REDEPLOY },
  }),
]);

export const DEFAULT_REPO = 'jdoan5/Angular';
// A Cloud Run cold start took 10 s on 2026-12-02: 15 s each, and one retry.
const BACKEND_TIMEOUT_MS = 15_000;
const BACKEND_TRIES = 2;
const API_TIMEOUT_MS = 15_000;
/** GitHub lists at most 300 changed files per comparison and can't page
 *  them, so a list this long may hide the one file that matters. */
export const COMPARE_FILE_CAP = 300;
/** Vercel builds for a couple of minutes after a push: a lag on commits
 *  younger than this is a deploy in progress, reported but not drift. */
export const DEPLOY_GRACE_MINUTES = 30;
const SHOWN_PATHS = 3;

const SHA = /^[0-9a-f]{40}$/;
// The same rules as catalog-issue.mjs: owner/repo, https anywhere (plain
// http only on this machine, for the tests), and a token that is one line
// of printable ASCII (anything else makes fetch quote it in an error).
const REPO = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const API = /^(?:https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?(?:\/[A-Za-z0-9._/-]*)?|http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?)$/;
const TOKEN = /^[\x21-\x7e]{1,8192}$/;
// Paths shown in an item: plain repo paths only, shown relative to ai-lab/.
const SHOWABLE = /^ai-lab\/[A-Za-z0-9._/-]{1,120}$/;

const errorText = (err) => {
  const code = err?.cause?.code ? ` (${err.cause.code})` : '';
  return `${String(err?.message ?? err)}${code}`.replace(/\s+/g, ' ').slice(0, 200);
};

// ---------------------------------------------------------------- the backends

/** The commit a backend reports on GET /api/agent: 40 hex, or null when it
 *  answers without one (built before the version check). Throws when it
 *  does not answer, or not with the lab's health answer, after the retry. */
export async function reportedCommit(url, { fetchImpl = (...a) => fetch(...a), timeoutMs = BACKEND_TIMEOUT_MS } = {}) {
  let last;
  for (let i = 0; i < BACKEND_TRIES; i++) {
    try {
      // No token, and no redirect: the URL is the endpoint, and a move
      // should say so rather than be followed.
      const res = await fetchImpl(url, {
        method: 'GET',
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json', 'user-agent': 'ai-lab-catalog-watch' },
      });
      if (!res.ok) {
        await res.body?.cancel();
        throw new Error(`HTTP ${res.status}`);
      }
      const body = await res.json();
      if (body?.ok !== true) throw new Error("not the lab's health answer");
      return typeof body.commit === 'string' && SHA.test(body.commit) ? body.commit : null;
    } catch (err) {
      last = err;
    }
  }
  throw last;
}

// ---------------------------------------------------------------- GitHub

/** GET-only access to one repo: main's commit, and comparisons, each asked
 *  once per run. Throws on a bad repo, API URL or token before any call. */
export function gitHub({ repo, token, apiUrl = 'https://api.github.com', fetchImpl = (...a) => fetch(...a) }) {
  if (!REPO.test(String(repo ?? ''))) throw new Error('GITHUB_REPOSITORY must be owner/repo');
  const api = String(apiUrl).replace(/\/+$/, '');
  if (!API.test(api)) throw new Error(`refusing GitHub API URL ${api}`);
  if (token && !TOKEN.test(token)) throw new Error('GITHUB_TOKEN is malformed (not one line of printable ASCII); its value is not printed');

  const get = async (path, { missingOk = false } = {}) => {
    const res = await fetchImpl(`${api}${path}`, {
      method: 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'ai-lab-catalog-watch',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    });
    if (missingOk && res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok) {
      // Not the body: an anonymous rate-limit answer names the caller's IP.
      await res.body?.cancel();
      const limited = res.headers.get('x-ratelimit-remaining') === '0' ? ' (rate limit reached; a GITHUB_TOKEN raises it)' : '';
      throw new Error(`GitHub GET ${path} answered HTTP ${res.status}${limited}`);
    }
    return res.json();
  };

  let main = null;
  const compares = new Map();
  return {
    mainCommit() {
      main ??= get(`/repos/${repo}/branches/main`).then((data) => {
        const sha = data?.commit?.sha;
        if (!SHA.test(String(sha))) throw new Error('GitHub did not answer with the commit of main');
        return sha;
      });
      return main;
    },
    /** { status, paths, capped, oldest } for base...head, or null when
     *  GitHub does not know a commit (404). */
    compare(base, head) {
      const key = `${base}...${head}`;
      if (!compares.has(key)) compares.set(key, get(`/repos/${repo}/compare/${key}`, { missingOk: true }).then((d) => d && comparison(d)));
      return compares.get(key);
    },
  };
}

const STATUSES = new Set(['identical', 'ahead', 'behind', 'diverged']);

/** The parts of a compare answer this check reads. `paths` has both sides
 *  of a rename: moving a served file away changes the image too. `oldest`
 *  is when the oldest commit head has and base lacks was committed, when
 *  GitHub listed every one of them (it lists 250 at most). */
function comparison(data) {
  if (!STATUSES.has(data?.status)) throw new Error('GitHub answered a comparison without a known status');
  const files = Array.isArray(data.files) ? data.files : null;
  const paths = new Set();
  for (const f of files ?? []) {
    for (const p of [f?.filename, f?.previous_filename]) if (typeof p === 'string') paths.add(p);
  }
  const commits = Array.isArray(data.commits) ? data.commits : [];
  const oldest = commits.length && commits.length === data.total_commits ? Date.parse(commits[0]?.commit?.committer?.date) : NaN;
  return {
    status: data.status,
    paths: [...paths],
    // A very large comparison can come without its file list at all.
    capped: files === null ? data.status !== 'identical' : files.length >= COMPARE_FILE_CAP,
    oldest: Number.isFinite(oldest) ? oldest : null,
  };
}

// ---------------------------------------------------------------- the check

const finding = (item, fix, severity = 'drift') => ({ area: 'deploys', item, fix, severity });
const fileCount = (n, capped) => `${n}${capped ? '+' : ''} relevant file${n === 1 && !capped ? '' : 's'}`;
const UNKNOWN = 'a commit GitHub does not know (built from an unpushed or rewritten commit)';

/** A few of the paths, relative to ai-lab/ as the issue's commands are. */
function shown(paths) {
  const show = paths.filter((p) => SHOWABLE.test(p)).slice(0, SHOWN_PATHS).map((p) => `\`${p.slice('ai-lab/'.length)}\``);
  const more = paths.length - show.length;
  return show.length ? `: ${show.join(', ')}${more ? ` and ${more} more` : ''}` : '';
}

/** What a backend that runs `commit` is missing from main, as findings. */
async function lag(backend, commit, gh, now) {
  const main = await gh.mainCommit();
  if (commit === main) return [];
  const runs = `${backend.name} runs ${sha7(commit)}`;
  const forward = await gh.compare(commit, main);
  if (!forward) return [finding(`${runs}, ${UNKNOWN}`, backend.fix.offMain(commit))];
  if (forward.status === 'identical') return [];
  let { paths, capped } = forward;
  // 'ahead' (main has commits the backend lacks) is the usual lag. Anything
  // else means the backend runs commits main does not have: three dots
  // compare from where the two split, so its own side is asked for too.
  const offMain = forward.status !== 'ahead';
  if (offMain) {
    const back = await gh.compare(main, commit);
    if (!back) return [finding(`${runs}, ${UNKNOWN}`, backend.fix.offMain(commit))];
    paths = [...new Set([...paths, ...back.paths])];
    capped ||= back.capped;
  }
  const relevant = paths.filter(backend.serves).sort();
  const fix = offMain ? backend.fix.offMain(commit) : backend.fix.behind(commit);
  if (!relevant.length && !capped) {
    return [finding(offMain
      ? `${runs}, which is not on main, but differs from it only in files it does not serve`
      : `${runs}; main has moved on only in files it does not serve`, 'nothing to do', 'info')];
  }
  if (!relevant.length) {
    return [finding(`${runs}${offMain ? ', which is not on main,' : ','} and more files changed ${offMain ? 'since the two split' : 'on main since'} than GitHub lists (${COMPARE_FILE_CAP}), so a relevant change can't be ruled out`, fix)];
  }
  const count = fileCount(relevant.length, capped);
  // Committed, not pushed: a commit pushed long after it was made gets no
  // grace, which errs towards drift.
  const minutes = forward.oldest === null ? Infinity : (now - forward.oldest) / 60_000;
  if (backend.deploysOnPush && !offMain && minutes < DEPLOY_GRACE_MINUTES) {
    return [finding(`${runs}; main changed ${count} since, all in commits from the last ${Math.max(1, Math.ceil(minutes))} min, so its deploy is likely still running`,
      'nothing to do unless the next run still lists it', 'info')];
  }
  return [finding(offMain
    ? `${runs}, which is not on main; ${count} changed on main or on its branch since the two split${shown(relevant)}`
    : `${runs}, ${count} changed on main since${shown(relevant)}`, fix)];
}

/**
 * The Deploys check over `backends`. Returns { findings, errors, summary }:
 * findings as catalog-watch.mjs makes them (area 'deploys'), errors as
 * text (a backend that did not answer, a GitHub call that failed: the check
 * could not run), and summary { [backend]: sha7 | 'no commit' | 'no answer',
 * main?: sha7 }. GitHub is asked only once a backend reports a commit.
 */
export async function checkDeploys(opts = {}) {
  const env = opts.env ?? process.env;
  const {
    backends = BACKENDS,
    repo = env.GITHUB_REPOSITORY || DEFAULT_REPO,
    token = env.GITHUB_TOKEN || '',
    apiUrl = env.GITHUB_API_URL || 'https://api.github.com',
    fetchImpl = (...a) => fetch(...a),
    timeoutMs = BACKEND_TIMEOUT_MS,
    now = () => new Date(),
  } = opts;
  const findings = [];
  const errors = [];
  const summary = {};
  // Backends first, then main: a push landing in between makes a backend
  // look behind for one run, never ahead of main.
  const answers = await Promise.all(backends.map((b) => reportedCommit(b.url, { fetchImpl, timeoutMs })
    .then((commit) => ({ commit }), (err) => ({ err }))));
  let gh = null;
  let main = null;
  for (const [i, b] of backends.entries()) {
    const { commit, err } = answers[i];
    if (err) {
      summary[b.name] = 'no answer';
      errors.push(`${b.name} did not answer GET /api/agent: ${errorText(err)}`);
      continue;
    }
    summary[b.name] = commit ? sha7(commit) : 'no commit';
    if (!commit) {
      findings.push(finding(`${b.name} does not report its commit (built before the version check)`, b.fix.unreported));
      continue;
    }
    try {
      gh ??= gitHub({ repo, token, apiUrl, fetchImpl });
      findings.push(...(await lag(b, commit, gh, now().getTime())));
      main = await gh.mainCommit();
    } catch (err) {
      errors.push(`${b.name} runs ${sha7(commit)}, but comparing it with main failed: ${errorText(err)}`);
    }
  }
  if (main) summary.main = sha7(main);
  return { findings, errors, summary };
}
