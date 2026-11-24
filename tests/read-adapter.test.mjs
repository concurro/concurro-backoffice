/** Exercise durable v2 turn and consent records through the actual adapter. */
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import ts from 'typescript';

const source = await readFile(new URL('../src/lib/api/read-adapter.ts', import.meta.url), 'utf8');
const javascript = ts.transpileModule(source, {
	compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext }
}).outputText;
const output = new URL('../.svelte-kit/read-adapter-test.mjs', import.meta.url);
await mkdir(new URL('../.svelte-kit/', import.meta.url), { recursive: true });
await writeFile(output, javascript);
const { reviewFromRead, taskFromRead, enrichTask, historicalView, ciFromRead, activityFromRead, sponsorshipsFromRead, issueFromIndex, pullFromIndex, sponsorshipFromRead, turnsFromRead, runsFromRead, targetFromRead, targetConfigurationFromRead } = await import(output.href);

const prompt = {
	instructions: { shared: 'Follow the plan', role: 'review' },
	repository_snapshot: { commit: 'abc123' },
	response_schema: { type: 'object' },
	untrusted_context: { issue: 'User supplied text' }
};
const detail = (records, attempts = []) => ({ records, history: { attempts } });

test('baseline turn keeps its original prompt, response and runner', async () => {
	const turn = 'baseline-turn';
	const records = [{ entity: 'turn', body: {
		turn_id: turn, operation: 'review', admitted_at: '2026-11-21T10:00:00Z',
		prompt_body_base64: Buffer.from(JSON.stringify(prompt)).toString('base64'),
		result: { outcome: 'ok', response: { answer: 'baseline result' } },
		runner_sessions: [{ session_id: 'session-a', run_id: '12345' }]
	} }];
	const [actual] = await turnsFromRead(detail(records), () => { throw new Error('baseline should not fetch an artifact'); });
	assert.match(actual.prompt.instructions, /Follow the plan/);
	assert.match(actual.prompt.snapshot, /abc123/);
	assert.match(actual.prompt.schema, /object/);
	assert.match(actual.prompt.untrusted, /User supplied text/);
	assert.match(actual.response, /baseline result/);
	assert.equal(actual.run.id, 12345);
	assert.equal(actual.outcome, 'ok');
});

test('live turn resolves prompt and response artifacts and status runner', async () => {
	const turn = 'live-turn';
	const records = [{ entity: 'turn', body: {
		turn_id: turn,
		submitted: { turn_id: turn, stage: 'review', role: 'pr_reviewer', profile: 'reviewer',
			submitted_at: '2026-11-21T10:00:00Z', prompt: { sha256: 'prompt-digest' } },
		status_snapshot: { status: 'finished', started_at: '2026-11-21T10:00:02Z',
			runner: { session_id: 'session-b', run_id: '34567/2', run_attempt: 2 } },
		finished: { outcome: 'succeeded', elapsed_seconds: 3.5, response: { sha256: 'response-digest' } }
	} }];
	const reads = [];
	const [actual] = await turnsFromRead(detail(records, [{ id: turn }]), async (id, digest) => {
		reads.push([id, digest]);
		return digest === 'prompt-digest' ? prompt : { answer: 'live result' };
	});
	assert.deepEqual(reads, [[turn, 'prompt-digest'], [turn, 'response-digest']]);
	assert.match(actual.prompt.instructions, /Follow the plan/);
	assert.match(actual.prompt.snapshot, /abc123/);
	assert.match(actual.response, /live result/);
	assert.equal(actual.run.id, 34567);
	assert.equal(actual.run.attempt, 2);
	assert.equal(actual.run.runner, 'session-b');
	assert.equal(actual.outcome, 'ok');
	assert.equal(actual.durationMs, 3500);
});

test('withdrawal remains visible with the retained provider funding state', () => {
	const view = sponsorshipFromRead([
		{ entity: 'consent_state', body: {
			slots: { openai: { status: 'withdrawn', sponsor_id: null } },
			provider_funding: { openai: 'contributed' }
		} },
		{ entity: 'consent_removal', body: { provider: 'openai', fact: { actor: { id: 42 } } } }
	]);
	assert.equal(view.slots.openai.status, 'withdrawn');
	assert.equal(view.provider_funding.openai, 'contributed');
	assert.equal(view.history[0].transition, 'withdraw');
	assert.equal(view.facts[0].command, 'withdraw');
});


test('run lists keep the latest attempt once and put recent work first', () => {
    const row = (id, attempt, created_at, conclusion = 'success') => ({ item_id: `${id}/${attempt}`, source_at: created_at,
        document: { id, attempt, created_at, status: 'completed', conclusion, head_branch: 'task/plan' } });
    const runs = runsFromRead([
        row(1, 2, '2026-11-20T10:00:00Z', 'failure'), row(1, 1, '2026-11-20T09:00:00Z'),
        row(2, 1, '2026-11-21T10:00:00Z'), row(1, 2, '2026-11-20T10:00:00Z', 'failure')
    ]);
    assert.deepEqual(runs.map((run) => [run.id, run.attempt]), [[2, 1], [1, 2]]);
    assert.equal(runs[1].status, 'failure');
    assert.equal(runs[1].title, 'task/plan');
});

test('target configuration presents only the supplied repository identities', () => {
    const target = targetFromRead({ upstream: 'acme/upstream', fork: 'acme/fork', issue_repository: 'acme/issues', private: 'not for display' });
    assert.deepEqual(JSON.parse(target.config), { upstream: 'acme/upstream', issue_repository: 'acme/issues', fork: 'acme/fork' });
});


test('current target configuration preserves source and models separately from identities', () => {
    const current = targetConfigurationFromRead({
        mode: 'autonomous', default_branch: 'executor',
        roster: [{ role: 'triage', agent: 'fast', profile: 'fast' }],
        profiles: [{ name: 'fast', provider: 'openai', model: 'gpt-fast', effort: 'low' }],
        settings: { max_model_calls: 48, base: 'main', limits: { changed_files: null } },
        source: { repository: 'acme/fork', branch: 'executor', sha: 'a'.repeat(40) }
    });
    assert.equal(current.mode, 'autonomous');
    assert.equal(current.defaultBranch, 'executor');
    assert.equal(current.roster[0].profile, current.profiles[0].name);
    assert.equal(current.profiles[0].model, 'gpt-fast');
    assert.equal(JSON.parse(current.config).base, 'main');
    assert.equal(current.source.sha, 'a'.repeat(40));
    const identity = targetFromRead({ upstream: 'acme/upstream', fork: 'acme/fork', issue_repository: 'acme/issues' });
    assert.equal(identity.roster.length, 0);
    assert.equal(identity.config.includes('max_model_calls'), false);
});


test('issue tables keep source identity, labels, author and state across both index shapes', () => {
    const document = { number: 26, title: 'Keep MARF usable', state: 'closed', user: { login: 'author' },
        labels: [{ name: 'concurro' }, 'bug'], updated_at: '2026-11-21T10:00:00Z' };
    const row = { item_id: '26', source_at: '2026-11-20T10:00:00Z', document };
    const issue = issueFromIndex(row, 'acme/fork');
    assert.deepEqual(issueFromIndex({ ...row, document: { document } }, 'acme/fork'), issue);
    assert.equal(issue.issue, 26);
    assert.equal(issue.author, 'author');
    assert.equal(issue.state, 'closed');
    assert.deepEqual(issue.labels, ['concurro', 'bug']);
    assert.equal(issue.updatedAt, document.updated_at);
    assert.equal(issue.sponsorships, undefined);
});

test('retained PR tables preserve branch, head, update time and merged state', () => {
    const document = { number: 52, title: 'Keep MARF usable', state: 'closed', merged_at: '2026-11-21T10:00:00Z',
        draft: false, head: { ref: 'concurro/26', sha: 'a'.repeat(40) }, base: { ref: 'main' },
        updated_at: '2026-11-21T10:00:00Z' };
    const row = { item_id: '52', source_at: '', document };
    const pull = pullFromIndex(row);
    assert.deepEqual(pullFromIndex({ ...row, document: { document } }), pull);
    assert.equal(pull.state, 'merged');
    assert.equal(pull.branch, 'concurro/26');
    assert.equal(pull.baseBranch, 'main');
    assert.equal(pull.headSha, 'a'.repeat(40));
    assert.equal(pull.updatedAt, document.updated_at);
    assert.equal(pullFromIndex({ ...row, document: { ...document, state: 'open', merged_at: null, draft: true } }).draft, true);
});

test('sparse retained rows do not invent PR state, head or branch', () => {
    const pull = pullFromIndex({ item_id: '9', source_at: '2026-11-21T10:00:00Z', document: {} });
    assert.equal(pull.number, 9);
    assert.equal(pull.state, 'unknown');
    assert.equal(pull.branch, '');
    assert.equal(pull.headSha, '');
    assert.equal(pull.updatedAt, '2026-11-21T10:00:00Z');
});

test('GitHub-open issues and their PRs retain the independent Concurro stage', () => {
    // The former Python summary used stage labels, and pulls_by_issue used TASK_BRANCH.
    for (const stage of ['gates', 'ready', 'planned', 'clarify', 'blocked', 'stopped', 'budget_exhausted']) {
        const issue = issueFromIndex({ item_id: '26', source_at: '', document: {
            number: 26, state: 'open', labels: [{ name: 'concurro' }, { name: `concurro:stage:${stage.replaceAll('_', '-')}` }]
        } }, 'acme/issues');
        const pull = pullFromIndex({ item_id: '44', source_at: '', document: {
            state: 'open', head: { ref: 'concurro/issue-26-caa1cb253880' }
        } }, [issue]);
        assert.equal(issue.state, 'open');
        assert.equal(issue.workflowStage, stage);
        assert.equal(pull.state, 'open');
        assert.equal(pull.workflowStage, stage);
        assert.deepEqual(pull.issue, { owner: 'acme', repo: 'issues', issue: 26 });
    }
});

test('absent or conflicting workflow evidence never implies merge readiness', () => {
    for (const labels of [[], ['concurro'], ['concurro:stage:gates', 'concurro:stage:blocked']]) {
        const issue = issueFromIndex({ item_id: '26', source_at: '', document: { labels, state: 'open' } }, 'acme/issues');
        assert.equal(issue.workflowStage, undefined);
    }
    const unknown = issueFromIndex({ item_id: '26', source_at: '', document: {
        labels: ['concurro:stage:future-stage'], state: 'open'
    } }, 'acme/issues');
    assert.equal(unknown.workflowStage, 'future_stage');
});

test('unrelated PR branches cannot borrow an issue workflow stage', () => {
    const issues = [{ owner: 'acme', repo: 'issues', issue: 26, workflowStage: 'gates' }];
    for (const branch of ['feature/26', 'concurro/issue-026-abcd', 'concurro/issue-26-abcd/other', 'concurro/issue-27-abcd']) {
        const pull = pullFromIndex({ item_id: '44', source_at: '', document: { head: { ref: branch } } }, issues);
        assert.equal(pull.issue, undefined);
        assert.equal(pull.workflowStage, undefined);
    }
});


test('PR checks and counts preserve former Python rollup semantics and old index rows', () => {
    for (const [checks, expected] of [[null, 'unknown'], [[], 'none'], [[{ status: 'completed', conclusion: 'skipped' }, { status: 'completed', conclusion: 'success' }], 'passing'], [[{ status: 'completed', conclusion: 'failure' }], 'failing'], [[{ status: 'in_progress' }, { status: 'completed', conclusion: 'failure' }], 'pending']]) {
        assert.equal(ciFromRead(checks), expected);
    }
    const pull = pullFromIndex({ item_id: '44', source_at: '', document: { number: 44, open: true,
        ref: 'concurro/issue-26-aabb', sha: 'a'.repeat(40), additions: 1300, deletions: 92,
        runs: [{ status: 'completed', conclusion: 'skipped' }, { status: 'completed', conclusion: 'success' }] } });
    assert.equal(pull.state, 'open');
    assert.equal(pull.headSha, 'a'.repeat(40));
    assert.equal(pull.ci, 'passing');
    assert.deepEqual([pull.additions, pull.deletions], [1300, 92]);
});

test('live task detail retains approvals, readable plan, paused stage, review phases and completion', () => {
    const source = { id: 'live-task', repository: 'acme/issues', issue_number: 26, stage: 'blocked', mode: 'manual', reason: 'Paused', revision: 5 };
    const snapshot = { plan: { id: 'plan-a', body: { summary: 'Plan summary', steps: ['Do the work'], files: [{ path: 'reader.rs' }], tests: ['Replay'] } },
        enrollment: { source_at: '2026-11-20T10:00:00Z' }, budgets: { model_calls: { used: 5, max: 48 } } };
    const task = taskFromRead(source, { records: [{ entity: 'contribution_task', body: { snapshot } }], history: {
        state: { retry_stage: 'Review', requirements: { body: 'Issue requirements' } },
        approvals: [{ plan_id: 'plan-a' }],
        design: [1, 2].map((phase) => ({ generation: 1, phase, plan_id: 'plan-a', seats: [] })),
        terminal_pr: { merged: true, merge_commit_sha: 'merge-sha', gates_verified: true, recorded_at: '2026-11-21T10:00:00Z' }
    } });
    assert.equal(task.atStage, 'review');
    assert.equal(task.body, 'Issue requirements');
    assert.equal(task.approvedPlanId, 'plan-a');
    assert.match(task.plans[0].body, /### Steps\n- Do the work/);
    assert.match(task.plans[0].body, /reader.rs/);
    assert.deepEqual(task.designReview.map((batch) => batch.phase), [1, 2]);
    assert.equal(task.budgets.modelCalls.used, 5);
    assert.equal(task.enrolledAt, snapshot.enrollment.source_at);
    assert.equal(task.completion.mergeSha, 'merge-sha');
    assert.equal(task.completion.observedStage, undefined);
});

test('index enrichment fills current task metadata without changing its workflow stage', () => {
    const task = taskFromRead({ id: 'task', repository: 'acme/issues', issue_number: 26, stage: 'gates', mode: 'manual', reason: null, revision: 2 });
    const issue = issueFromIndex({ item_id: '26', source_at: '', document: { title: 'Real title', user: { login: 'author' }, body: 'Requirements', labels: ['concurro:stage:gates'], state: 'open' } }, 'acme/issues');
    const pull = pullFromIndex({ item_id: '44', source_at: '', document: { state: 'open', draft: false, head: { ref: 'concurro/issue-26-aabb', sha: 'a'.repeat(40) }, additions: 1300, deletions: 92, check_runs: [{ status: 'completed', conclusion: 'success' }] } }, [issue]);
    const enriched = enrichTask(task, [issue], [pull]);
    assert.equal(enriched.stage, 'gates');
    assert.equal(enriched.title, 'Real title');
    assert.equal(enriched.body, 'Requirements');
    assert.equal(enriched.pr.ci, 'passing');
    assert.equal(enriched.pr.additions, 1300);
});

test('actual legacy projector fixture preserves historical phase evidence and report links', async () => {
    const manifest = JSON.parse(await readFile(new URL('./fixtures/historical_display.json', import.meta.url)));
    for (const record of manifest.views) {
        const view = historicalView({ deployment: manifest.deployment, observed_at: manifest.observed_at, record });
        assert.deepEqual(view.task.historical.provenance, record.provenance);
        assert.equal(view.issueWriter, false);
        assert.equal(view.task.historical.observedAt, manifest.observed_at);
        const { historical, sponsorships, ...task } = view.task;
        assert.deepEqual(sponsorships.charged_calls, record.usage?.charged_calls ?? []);
        assert.deepEqual(sponsorships.slots, {});
        assert.deepEqual(task, record.view.task);
        if (record.kind === 'contribution') assert.match(view.task.plans[0].body, /Read saved evidence/);
        else for (const summary of view.task.reports) assert.equal(record.reports[summary.id].report.id, summary.id);
    }
});

test('run list preserves timestamp duration and exact recorded task association', () => {
    const [run] = runsFromRead([{ item_id: '123/1', source_at: '', document: { id: 123, attempt: 1, status: 'completed', conclusion: 'success',
        created_at: '2026-11-21T09:59:00Z', run_started_at: '2026-11-21T10:00:00Z', updated_at: '2026-11-21T10:02:00Z',
        attribution: { repository: 'acme/issues', issue: 26, turn: 3, association: 'dispatched' } } }]);
    assert.equal(run.durationS, 120);
    assert.deepEqual(run.task, { owner: 'acme', repo: 'issues', issue: 26 });
    assert.equal(run.turn, 3);
});

test('own sponsorships keep consent action and actual charged debit attribution', () => {
    const [issue] = sponsorshipsFromRead({ facts: [
        { entity: 'consent', repository: 'acme/issues', number: 26, body: { provider: 'openai', fact: { action: 'Sponsor', actor: { id: 42 } } } },
        { entity: 'consent_state', repository: 'acme/issues', number: 26, body: { slots: { openai: { sponsor_id: '42', status: 'active' } }, provider_funding: { openai: 'contributed' } } }
    ], charged_calls: [{ repository: 'acme/issues', number: 26, provider: 'openai', sponsor: '42', calls: 3 }] });
    assert.equal(issue.sponsorships.slots.openai.sponsor_id, '42');
    assert.equal(issue.sponsorships.history[0].transition, 'sponsor');
    assert.equal(issue.sponsorships.charged_calls[0].calls, 3);
});

test('activity uses recorded outcomes and never shows an unsettled finished turn as still running', () => {
    const rows = activityFromRead([{ repository: 'acme/issues', issue: 26, turn: 'turn-a', stage: 'review', status: 'finished', outcome: 'succeeded', at: '2026-11-21T10:00:00Z' },
        { repository: 'acme/issues', issue: 26, turn: 'turn-b', stage: 'plan', status: 'unknown', at: '2026-11-21T09:00:00Z' }]);
    assert.equal(rows[0].text, 'finished the review turn');
    assert.equal(rows[1].text, 'ended as unknown the plan turn');
});


test('imported Python diagnostics preserve original prompt, response, timing, provider and serving attempt', async () => {
    const [turn] = await turnsFromRead({ records: [{ entity: 'imported_turn', body: { deployment: 'python', source_id: 'old-turn', stage: 'develop', status: 'finished',
        serving_run: '123/2', serving_session: 'served-session', session_scope: 'implementer', requested_turn: 3,
        source_record: { agent: JSON.stringify({ profile: 'implementer' }), provider: 'openai', outcome: 'ok', created: 100, started: 102, finished: 107,
            prompt: JSON.stringify(prompt), response: JSON.stringify({ answer: 'Historical result' }), workspace: JSON.stringify({ edits: [{ path: 'reader.rs', content: 'saved code' }] }) } } }] }, async () => null);
    assert.equal(turn.stage, 'implement');
    assert.equal(turn.agent, 'implementer');
    assert.equal(turn.outcome, 'ok');
    assert.equal(turn.queuedMs, 2000);
    assert.equal(turn.durationMs, 5000);
    assert.equal(turn.run.id, 123);
    assert.equal(turn.run.attempt, 2);
    assert.equal(turn.session.turn, 3);
    assert.match(turn.prompt.instructions, /Follow the plan/);
    assert.match(turn.response, /Historical result/);
    assert.match(turn.diff, /reader.rs/);
});


test('standalone reviews retain current PR base movement and one latest verdict per reviewer and round', () => {
    const task = { id: 'review-task', repository: 'acme/upstream', issue_number: 44, stage: 'complete', mode: 'manual', revision: 9 };
    const snapshot = { head: 'head', base_tip: 'old-base', base_ref: 'main', merge_base: 'merge-base', configuration: { max_model_calls: 48 } };
    const records = [{ entity: 'standalone_review', body: { round: 2, snapshot, used_model_calls: 4, enrolled_at: '2026-11-20T10:00:00Z' } },
        { entity: 'target_index', body: { kind: 'pull', document: { head: { sha: 'head' }, base: { sha: 'new-base', ref: 'main' }, state: 'closed', merged_at: '2026-11-21T10:00:00Z' } } },
        ...[1, 2].map((round) => ({ entity: 'report', body: { report_id: `report-${round}`, standalone_task_id: task.id, status: 'confirmed', body: `<!-- concurro:task-report:report-${round} -->\n${JSON.stringify({ reviewer: 'reviewer', round, head: 'head' })}` } }))];
    const view = reviewFromRead(task, { records, history: { rounds: [1, 2].map((number) => ({ number, snapshot })), attempts: [
        { round: 1, reviewer_id: 'reviewer', validated_report: { verdict: 'changes_requested' } },
        { round: 2, reviewer_id: 'reviewer', validated_report: null },
        { round: 2, reviewer_id: 'reviewer', validated_report: { verdict: 'approve' } }
    ] } });
    assert.equal(view.changedSinceReview, true);
    assert.equal(view.observed.merged, true);
    assert.equal(view.rounds[1].reviewers.length, 1);
    assert.equal(view.rounds[1].reviewers[0].verdict, 'approve');
    assert.equal(view.rounds[1].reviewers[0].reportId, 'report-2');
    assert.equal(view.rounds[0].reviewers[0].reportId, 'report-1');
    assert.equal(view.enrolledAt, '2026-11-20T10:00:00Z');
});


test('run lists retain an original serving attempt without lending its identity to a rerun', () => {
    const row = (attempt, attribution) => ({ item_id: `123/${attempt}`, source_at: '', document: { id: 123, attempt, attribution,
        status: 'completed', conclusion: 'success', created_at: '2026-11-21T10:00:00Z' } });
    const [first] = runsFromRead([row(2, null), row(1, { repository: 'acme/issues', issue: 7, kind: 'contribution', turn: 1,
        historical: true, deployment: 'python', source_id: 'original', association: 'assigned' })]);
    assert.equal(first.attempt, 1);
    assert.deepEqual(first.diagnostic, { deployment: 'python', sourceId: 'original' });
    const [second] = runsFromRead([row(1, null), row(2, { repository: 'acme/upstream', issue: 9, kind: 'review', association: 'assigned' })]);
    assert.equal(second.attempt, 2);
    assert.equal(second.kind, 'review');
});

test('missing historical debit evidence stays explicitly unavailable', () => {
    const rows = sponsorshipsFromRead({ facts: [], charged_calls: [], unavailable: [{ repository: 'acme/issues', number: 7, reason: 'Checkpoint lacks credential debit evidence.' }] });
    assert.equal(rows.length, 0);
    assert.equal(rows.usageUnavailable.length, 1);
});


test('historical charges alone never claim a pending current consent request', () => {
    const [issue] = sponsorshipsFromRead({ facts: [], charged_calls: [{ id: 'old-debit', repository: 'acme/issues', number: 7,
        kind: 'contributed', provider: 'openai', sponsor: '42', calls: 3 }] });
    assert.equal(issue.sponsorships.status, 'unknown');
    assert.equal(issue.sponsorships.scope, 'own');
    assert.deepEqual(issue.sponsorships.slots, {});
});

test('reviewer badges and readiness share the current-head round selector', async () => {
    const source = await readFile(new URL('../src/lib/meta.ts', import.meta.url), 'utf8');
    const parsed = ts.createSourceFile('meta.ts', source, ts.ScriptTarget.Latest, true);
    const selector = parsed.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === 'currentReviewRound');
    const module = new URL('../.svelte-kit/review-head-test.mjs', import.meta.url);
    await writeFile(module, ts.transpileModule(selector.getText(parsed), { compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext } }).outputText);
    const { currentReviewRound } = await import(module.href);
    const task = { pr: { headSha: 'ddddddd' }, rounds: [{ headSha: 'bbbbbbb', votes: [{ verdict: 'approve' }] }] };
    assert.equal(currentReviewRound(task), undefined);
    task.rounds.push({ headSha: 'd'.repeat(40), votes: [{ verdict: 'pending' }] });
    assert.equal(currentReviewRound(task), task.rounds[1]);
});

/** Intake remarks stay visible for current and historical report spellings. */
test('intake reports expose remarks and preserve historical concerns', () => {
    const source = { id: 'task', repository: 'acme/issues', issue_number: 26, stage: 'plan', revision: 2 };
    for (const field of ['remarks', 'concerns']) {
        const task = taskFromRead(source, { records: [], history: { attempts: [{
            id: 'intake-turn', operation: 'intake', report: { accepted: true, raw_report: {
                decision: 'proceed', rationale: 'Fits', [field]: ['Check stream callers.']
            } }
        }] } });
        assert.deepEqual(task.intake[0].remarks, ['Check stream callers.']);
    }
});
