/** Exercise page loads against the actual Rust response shapes and frozen legacy projector output. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

await mkdir(new URL('../.svelte-kit/', import.meta.url), { recursive: true });
const transpile = (source) => ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText;
await writeFile(new URL('../.svelte-kit/parity-adapter.mjs', import.meta.url), transpile(await readFile(new URL('../src/lib/api/read-adapter.ts', import.meta.url), 'utf8')));
let source = transpile(await readFile(new URL('../src/lib/api/live.ts', import.meta.url), 'utf8'));
source = source.replace(/^import .*cache\.svelte\.ts';$/m, `const cached = (_key, load) => ({ load }); const cacheEpoch = () => 0; const clearTaskCache = () => {};`)
    .replace(/^import .*#lib\/paths\.ts';$/m, `const base = '/concurro';`)
    .replace(/^import .*events\.ts';$/m, `const follow = () => () => {};`)
    .replace(/^import .*read-model\.ts';$/m, `class ApiError extends Error { constructor(status, message) { super(message); this.status = status; } } const readModel = (path) => globalThis.__parityRead(path);`)
    .replace(/^export \{ ApiError \} from .*;$/m, '')
    .replace("'./read-adapter.ts'", "'./parity-adapter.mjs'")
    .replace(/^import .*session\.svelte\.ts';$/m, `const session = { me: {}, targets: [] }; const remember = () => {};`);
const output = new URL('../.svelte-kit/live-parity.mjs', import.meta.url);
await writeFile(output, source);
const { api } = await import(output.href);
const manifest = JSON.parse(await readFile(new URL('./fixtures/historical_display.json', import.meta.url)));
const [historicalTask, historicalReview] = manifest.views;
const repository = historicalTask.repository;
const [owner, repo] = repository.split('/');
const target = { upstream: repository, issue_repository: repository, fork: 'acme/runner' };
const issue = { item_id: '26', source_at: '2026-11-21T10:00:00Z', document: { number: 26, title: 'Current issue', user: { login: 'author' },
    state: 'open', labels: [{ name: 'concurro:stage:gates' }], body: 'Current requirements', updated_at: '2026-11-21T10:00:00Z' } };
const pull = { item_id: '44', source_at: '', document: { number: 44, title: 'Current contribution', state: 'open', draft: false,
    head: { ref: 'concurro/issue-26-aabb', sha: 'a'.repeat(40) }, additions: 1300, deletions: 92,
    check_runs: [{ status: 'completed', conclusion: 'skipped' }, { status: 'completed', conclusion: 'success' }] } };
const live = { id: 'live-task', kind: 'contribution', repository, issue_number: 26, stage: 'gates', reason: null, mode: 'manual', revision: 5 };
const detail = { task: live, viewer: { tier: 'writer' }, records: [], history: { attempts: [] } };

/** Answer the same endpoints production page loads consume, and fail unexpected reads. */
function read(path) {
    const url = new URL(path, 'http://local');
    if (url.pathname === '/targets') return { targets: [target] };
    if (url.pathname === '/tasks') return { tasks: [live], next_cursor: null };
    if (url.pathname === '/activity') return { events: [{ repository, issue: 26, turn: 'turn-1', stage: 'review', status: 'finished', outcome: 'succeeded', at: '2026-11-21T10:00:00Z' }] };
    if (url.pathname.endsWith('/historical')) return { rows: manifest.views.filter((record) => record.kind === url.searchParams.get('kind')).map((record) => ({ deployment: manifest.deployment, observed_at: manifest.observed_at, record })), next_cursor: null };
    if (url.pathname.endsWith('/index')) return { rows: url.searchParams.get('kind') === 'issue' ? [issue, { item_id: '7', source_at: '', document: { number: 7, title: 'Historical issue' } }] : [pull], next_cursor: null };
    if (url.pathname === `/issues/${repository}/7`) return { task: null, issue: { document: { title: 'Historical issue' } }, historical_turns: [] };
    if (url.pathname === `/issues/${repository}/26`) return { task: live, issue: { document: issue.document } };
    if (url.pathname === '/tasks/live-task') return detail;
    throw new Error(`Unexpected read ${path}`);
}
globalThis.__parityRead = async (path) => read(path);

test('overview and target loads retain current metadata and historical enrollment without duplication', async () => {
    const overview = await api.overview().load();
    assert.equal(overview.tasks.length, 2);
    assert.equal(overview.issues.length, 0);
    assert.equal(overview.activity[0].text, 'finished the review turn');
    const current = overview.tasks.find((task) => task.issue === 26);
    assert.equal(current.title, 'Current issue');
    assert.equal(current.pr.number, 44);
    assert.equal(current.pr.ci, 'passing');
    assert.equal(current.pr.additions, 1300);
    const view = await api.target(owner, repo).load();
    assert.equal(view.tasks.length, 2);
    assert.equal(view.indexedPulls[0].ci, 'passing');
});

test('historical task sections and review reports preserve the actual old projector output', async () => {
    const task = await api.task(owner, repo, 7);
    assert.equal(task.issueWriter, false);
    assert.equal(task.task.historical.deployment, manifest.deployment);
    for (const phase of ['intake', 'plan', 'design', 'review', 'timeline', 'pull']) {
        const section = await api.taskSection(task.task, phase).load();
        assert.deepEqual(section.task, task.task);
    }
    const review = await api.review(owner, repo, historicalReview.number).load();
    assert.equal(review.task.historical.observedAt, manifest.observed_at);
    for (const summary of review.task.reports) {
        const report = await api.report(owner, repo, historicalReview.number, summary.id).load();
        assert.deepEqual(report, historicalReview.reports[summary.id]);
    }
    assert.deepEqual((await api.turns(owner, repo, 7)).turns, []);
});

test('historical source failures stay visible to page error handling', async () => {
    globalThis.__parityRead = async (path) => {
        if (path.includes('/historical')) throw new Error('Historical source unavailable');
        return read(path);
    };
    try { await assert.rejects(api.target(owner, repo).load(), /Historical source unavailable/); }
    finally { globalThis.__parityRead = async (path) => read(path); }
});


test('failed GitHub refresh metadata reaches the saved-list UI while rows remain usable', async () => {
    globalThis.__parityRead = async (path) => {
        const result = read(path);
        if (path.includes('/index?')) return { ...result, cache: { observedAt: '2026-11-20T10:00:00Z', verified: '2026-11-20T10:00:00Z', stale: true, refreshing: false, state: 'failed', error: 'GitHub list refresh failed.' } };
        return result;
    };
    try {
        const target = await api.target(owner, repo).load();
        assert.equal(target.tasks.length, 2);
        assert.equal(target.cache.stale, true);
        assert.match(target.cache.error, /refresh failed/);
        assert.equal((await api.overview().load()).cache.state, 'failed');
    } finally { globalThis.__parityRead = async (path) => read(path); }
});


test('historical tasks and live plus historical standalone reviews use current observed PR metadata', async () => {
    const standalone = { ...live, id: 'review-live', kind: 'standalone_pr_review', issue_number: 55, stage: 'complete' };
    const currentHistoricalPull = { item_id: String(historicalReview.number), source_at: '', document: { number: historicalReview.number,
        title: 'Current historical PR title', state: 'open', draft: false, head: { ref: 'concurro/issue-7-aabb', sha: 'd'.repeat(40) },
        base: { ref: 'main', sha: 'e'.repeat(40) }, additions: 21, deletions: 4, check_runs: [{ status: 'completed', conclusion: 'success' }], updated_at: '2026-11-22T10:00:00Z' } };
    const currentLivePull = { item_id: '55', source_at: '', document: { number: 55, title: 'Current live review PR', state: 'open', draft: true,
        head: { ref: 'feature/review-me', sha: 'f'.repeat(40) }, base: { ref: 'main', sha: 'e'.repeat(40) }, additions: 8, deletions: 2 } };
    globalThis.__parityRead = async (path) => {
        const url = new URL(path, 'http://local');
        if (url.pathname === '/tasks') return { tasks: [live, standalone], next_cursor: null };
        if (url.pathname === '/tasks/review-live') return { task: standalone, viewer: { tier: 'writer' }, records: [{ entity: 'standalone_review', body: { round: 1,
            snapshot: { head: 'old-head', base_tip: 'old-base', configuration: {} } } }], history: {} };
        if (url.pathname.endsWith('/index') && url.searchParams.get('kind') === 'pull') return { rows: [pull, currentHistoricalPull, currentLivePull], next_cursor: null };
        if (url.pathname === `/issues/${repository}/7`) return { ...read(path), issue: { document: { number: 7, title: 'Current historical issue title', body: 'Current requirements', labels: ['concurro:stage:gates'] } } };
        return read(path);
    };
    try {
        const view = await api.target(owner, repo).load();
        const historical = view.tasks.find((task) => task.issue === 7);
        assert.equal(historical.pr.ci, 'passing');
        assert.equal(historical.pr.additions, 21);
        assert.deepEqual(historical.plans, historicalTask.view.task.plans);
        const summary = view.reviews.find((review) => review.pr === historicalReview.number);
        assert.equal(summary.ci, 'passing');
        assert.equal(summary.branch, 'concurro/issue-7-aabb');
        assert.equal(summary.headSha, 'd'.repeat(7));
        assert.equal(view.reviews.find((review) => review.pr === 55).ci, 'unknown');
        const task = await api.task(owner, repo, 7);
        assert.equal(task.task.title, 'Current historical issue title');
        assert.equal(task.task.pr.headSha, 'd'.repeat(7));
        assert.deepEqual(task.task.rounds, historicalTask.view.task.rounds);
        const historicalDetail = await api.review(owner, repo, historicalReview.number).load();
        assert.equal(historicalDetail.task.observed.head, 'd'.repeat(40));
        assert.equal(historicalDetail.task.observed.ci, 'passing');
        assert.deepEqual(historicalDetail.task.snapshot, historicalReview.view.task.snapshot);
        assert.deepEqual(historicalDetail.task.reports, historicalReview.view.task.reports);
        const liveDetail = await api.review(owner, repo, 55).load();
        assert.equal(liveDetail.task.observed.head, 'f'.repeat(40));
        assert.equal(liveDetail.task.observed.ci, 'unknown');
        assert.equal(liveDetail.task.snapshot.head, 'old-head');
    } finally { globalThis.__parityRead = async (path) => read(path); }
});
