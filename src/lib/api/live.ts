import { cached, cacheEpoch, clearTaskCache } from './cache.svelte.ts';
import { base } from '#lib/paths.ts';
import type { Command, LiveOperatorStatus, ReadFreshness, TargetConfiguration, TargetView, CredentialEntry, CredentialList, CredentialListing, CredentialPolicy, CredentialSecret, CredentialTypeId, IssueIntent, IssueRef, ModelProfile, Overview, RelayOverview, RelayPending, Report, ReviewCommand, ReviewView, Target, TargetRuns, Task, TaskSection, TaskView, Turn, TurnRuns } from '#lib/types.ts';
import { follow, type ChangeSource } from './events.ts';
import { ApiError, readModel, type ReadHistorical, type ReadIndexPage, type ReadTarget, type ReadTargetConfiguration, type ReadTask, type ReadTaskDetail, type ReadTaskPage, type ReadTranscriptLine, type ReadTranscriptPage } from './read-model.ts';
import { activityFromRead, enrichReview, enrichReviewSummary, enrichTask, historicalView, issueFromIndex, pullFromIndex, reportArtifact, reviewFromRead, reviewSummaryFromRead, runsFromRead, sponsorshipFromRead, sponsorshipsFromRead, targetFromRead, targetConfigurationFromRead, taskFromRead, turnsFromRead } from './read-adapter.ts';
import { remember, session, type Me } from './session.svelte.ts';

export { ApiError } from './read-model.ts';

/** Writes carry this header; the backend refuses writes without it. */
const WRITE_HEADER = { 'x-concurro-request': '1' };

/** Where sign-in starts; GitHub returns to `next` (an app path). */
export const signInUrl = (next = '/') => `${base}/auth/login?next=${encodeURIComponent(next)}`;

async function request<T>(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
	const response = await fetch(base + path, {
		method,
		credentials: 'same-origin',
		headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(method === 'GET' ? {} : WRITE_HEADER), ...headers },
		body: body === undefined ? undefined : JSON.stringify(body)
	});
	if (response.status === 401) {
		clearTaskCache();
		const next = location.pathname.slice(base.length) + location.search;
		location.assign(`${base}/signin?next=${encodeURIComponent(next || '/')}`);
		throw new ApiError(401, 'Sign in with GitHub to continue.');
	}
	const payload = await response.json().catch(() => null);
	if (!response.ok) {
		const detail = payload?.detail;
		throw new ApiError(response.status, typeof detail === 'string' ? detail : `The request failed (HTTP ${response.status}).`);
	}
	return payload as T;
}

/** Send a credential write under one mutation identity, repeating it once when its reply was lost. */
async function mutate<T>(method: string, path: string, body: object): Promise<T> {
	const identified = { ...body, mutation_id: crypto.randomUUID() };
	try {
		return await request<T>(method, path, identified);
	} catch (error) {
		if (error instanceof ApiError && ![502, 503, 504].includes(error.status)) throw error;
		return request<T>(method, path, identified);
	}
}

const path = (owner: string, repo: string, issue?: number) =>
	`${encodeURIComponent(owner)}/${encodeURIComponent(repo)}` + (issue === undefined ? '' : `/${issue}`);

/** Page the durable task list so navigation includes tasks beyond the first page. */
async function readTasks(filter?: string): Promise<ReadTask[]> {
	const tasks: ReadTask[] = [];
	let cursor: string | null = null;
	do {
		const query = new URLSearchParams();
		if (filter) query.set('target', filter);
		if (cursor) query.set('cursor', cursor);
		const page = await readModel<ReadTaskPage>(`/tasks${query.size ? `?${query}` : ''}`);
		tasks.push(...page.tasks);
		cursor = page.next_cursor;
	} while (cursor);
	return tasks;
}

/** Page one saved GitHub list belonging to a configured target. */
async function readIndex(owner: string, repo: string, kind: 'issue' | 'pull' | 'run'): Promise<ReadIndexPage['rows'] & { cache?: ReadFreshness }> {
	const rows: ReadIndexPage['rows'] & { cache?: ReadFreshness } = [];
	let cursor: string | null = null;
	do {
		const query = new URLSearchParams({ kind });
		if (cursor) query.set('cursor', cursor);
		const page = await readModel<ReadIndexPage>(`/targets/${path(owner, repo)}/index?${query}`);
		rows.push(...page.rows);
        if (page.cache) rows.cache = page.cache;
		cursor = page.next_cursor;
	} while (cursor);
	return rows;
}

/** Show the oldest verification and any failed refresh among the lists a page consumed. */
function listFreshness(reads: (ReadFreshness | undefined)[]): ReadFreshness | undefined {
    const known = reads.filter((read): read is ReadFreshness => !!read);
    if (!known.length) return undefined;
    const oldest = [...known].sort((a, b) => String(a.observedAt ?? '').localeCompare(String(b.observedAt ?? '')))[0];
    return { ...oldest, stale: known.some((read) => read.stale), refreshing: known.some((read) => read.refreshing),
        error: known.find((read) => read.error)?.error ?? null };
}

/** Page verified historical snapshots independently of the live task model. */
async function readHistorical(owner: string, repo: string, kind: 'contribution' | 'review'): Promise<ReadHistorical[]> {
    const rows: ReadHistorical[] = [];
    let cursor: string | null = null;
    do {
        const query = new URLSearchParams({ kind });
        if (cursor) query.set('cursor', cursor);
        const page = await readModel<{ rows: ReadHistorical[]; next_cursor: string | null }>(`/targets/${path(owner, repo)}/historical?${query}`);
        rows.push(...page.rows);
        cursor = page.next_cursor;
    } while (cursor);
    return rows;
}

/** Load current and historical rows under one configured target identity. */
async function readTarget(source: ReadTarget, taskRows?: ReadTask[]): Promise<TargetView> {
    const target = targetFromRead(source);
    const [owner, repo] = source.upstream.split('/');
    const [live, issueRows, pullRows, historicalTasks, historicalReviews] = await Promise.all([
        taskRows ?? readTasks(source.upstream), readIndex(owner, repo, 'issue'), readIndex(owner, repo, 'pull'),
        readHistorical(owner, repo, 'contribution'), readHistorical(owner, repo, 'review')
    ]);
    const indexedIssues = issueRows.map((row) => issueFromIndex(row, source.issue_repository));
    const indexedPulls = pullRows.map((row) => pullFromIndex(row, indexedIssues))
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.number - a.number);
    const tasks = live.filter((item) => item.kind === 'contribution').map((item) => enrichTask(taskFromRead(item), indexedIssues, indexedPulls));
    for (const row of historicalTasks) {
        if (!tasks.some((task) => task.issue === row.record.number)) tasks.push(enrichTask((historicalView(row) as TaskView).task, indexedIssues, indexedPulls));
    }
    const reviews = live.filter((item) => item.kind === 'standalone_pr_review').map(reviewSummaryFromRead);
    for (const row of historicalReviews) {
        const task = (historicalView(row) as ReviewView).task;
        if (!reviews.some((review) => review.pr === task.pr)) reviews.push({ owner: task.owner, repo: task.repo, pr: task.pr,
            title: task.title, open: task.observed.open, draft: task.observed.draft, branch: '', headSha: task.observed.head.slice(0, 7), ci: 'unknown', updatedAt: task.updatedAt });
    }
    const enrolled = new Set(tasks.map((task) => task.issue));
    return { target, tasks, reviews: reviews.map((review) => enrichReviewSummary(review, indexedPulls.find((pull) => pull.number === review.pr))), issues: indexedIssues.filter((issue) => !enrolled.has(issue.issue)), indexedPulls, cache: listFreshness([issueRows.cache, pullRows.cache]) };
}

/** Resolve an issue task through the stable task ID in the v2 issue response. */
async function readTaskView(owner: string, repo: string, issue: number): Promise<TaskView> {
    const page = await readModel<{ task: ReadTask | null; issue: { document?: Record<string, unknown> } }>(`/issues/${path(owner, repo, issue)}`);
    if (!page.task) {
        const historical = (await readHistorical(owner, repo, 'contribution')).find((row) => row.record.number === issue);
        if (!historical) throw new ApiError(404, 'No task evidence is available for this issue.');
        const view = historicalView(historical) as TaskView;
        const issues = page.issue.document ? [issueFromIndex({ item_id: String(issue), source_at: '', document: page.issue.document }, `${owner}/${repo}`)] : [];
        const pulls = (await readIndex(view.target.owner, view.target.repo, 'pull')).map((row) => pullFromIndex(row, issues));
        return { ...view, task: enrichTask(view.task, issues, pulls) };
    }
    const detail = await readModel<ReadTaskDetail>(`/tasks/${encodeURIComponent(page.task.id)}`);
    const targets = (await readModel<{ targets: ReadTarget[] }>('/targets')).targets;
    const target = targets.find((item) => item.issue_repository.toLowerCase() === `${owner}/${repo}`.toLowerCase());
    const viewTarget = targetFromRead(target ?? { upstream: `${owner}/${repo}`, issue_repository: `${owner}/${repo}`, fork: '' });
    viewTarget.writer = detail.viewer.tier === 'writer';
    const issueRow = issueFromIndex({ item_id: String(issue), source_at: '', document: page.issue.document ?? {} }, `${owner}/${repo}`);
    const pulls = detail.viewer.tier === 'writer' ? (await readIndex(viewTarget.owner, viewTarget.repo, 'pull')).map((row) => pullFromIndex(row, [issueRow])) : [];
    return { task: enrichTask(taskFromRead(detail.task, detail), page.issue.document ? [issueRow] : [], pulls), target: viewTarget, issueWriter: detail.viewer.tier === 'writer' };
}

/** Resolve original imported turn metadata under its existing writer-scoped API. */
async function historicalTurns(owner: string, repo: string, issue: number): Promise<ReadTaskDetail> {
    const page = await readModel<{ historical_turns: { deployment: string; source_id: string }[] }>(`/issues/${path(owner, repo, issue)}`);
    const bodies = await Promise.all(page.historical_turns.map((turn) => readModel<Record<string, unknown>>(`/imports/${encodeURIComponent(turn.deployment)}/turns/${encodeURIComponent(turn.source_id)}`)));
    return { records: bodies.map((body) => ({ entity: 'imported_turn', body })) } as ReadTaskDetail;
}

/** Preserve one signed action identity when its first response is uncertain. */
async function sendCommand(task: IssueRef, command: Command, argument?: string, review = false): Promise<string> {
	const action = crypto.randomUUID();
	const endpoint = review
		? `/api/tasks/${path(task.owner, task.repo, task.issue)}/commands`
		: `/api/repos/${path(task.owner, task.repo)}/issues/${task.issue}/commands`;
	const body = { command, argument };
	const send = () => request<{ request_id: string; status: string; reason?: string }>('POST', endpoint, body, { 'Idempotency-Key': action });
	let result;
	try {
		result = await send();
	} catch (error) {
		if (error instanceof ApiError && ![502, 503, 504].includes(error.status)) throw error;
		result = await send();
	}
	clearTaskCache();
	return result.reason ? `Command ${result.status}: ${result.reason}` : `Command ${result.status} for ${task.repo}#${task.issue}`;
}

/** Read the overview; a read that a command or account change outdated leaves the session's lists alone. */
async function readOverview(): Promise<Overview> {
	const epoch = cacheEpoch();
	const [targetPage, taskRows, activityPage] = await Promise.all([
        readModel<{ targets: ReadTarget[] }>('/targets'), readTasks(), readModel<{ events: Record<string, unknown>[] }>('/activity')
	]);
    const views = await Promise.all(targetPage.targets.map((source) => readTarget(source,
        taskRows.filter((task) => task.repository.toLowerCase() === source.issue_repository.toLowerCase()
            || task.kind === 'standalone_pr_review' && task.repository.toLowerCase() === source.upstream.toLowerCase()))));
    const tasks = views.flatMap((view) => view.tasks);
    const activity = [...activityFromRead(activityPage.events), ...tasks.flatMap((task) => task.timeline.map((event) => ({ ...event,
        id: `${task.owner}/${task.repo}#${task.issue}:${event.id}`, task: { owner: task.owner, repo: task.repo, issue: task.issue } }))) ]
        .sort((a, b) => b.at.localeCompare(a.at)).slice(0, 30);
    const result: Overview = { targets: views.map((view) => view.target), tasks, reviews: views.flatMap((view) => view.reviews), issues: views.flatMap((view) => view.issues), activity, cache: listFreshness(views.map((view) => view.cache)) };
	if (epoch === cacheEpoch()) remember(result);
	return result;
}

/** Follow live changes for as long as the app shell is shown. */
export const followChanges = () => follow(() => new EventSource(`${base}/api/v2/events`) as unknown as ChangeSource);

export const api = {
	async me(): Promise<Me> {
		const me = await request<Me>('GET', '/api/me');
		if (session.me.login && me.login !== session.me.login) clearTaskCache();
		session.me = me;
		return session.me;
	},
	/** List reads survive navigation and refresh in the background when stale. */
	overview: () => cached('overview', readOverview),
	target(owner: string, repo: string) {
		return cached(`target:${path(owner, repo)}`, async (): Promise<TargetView> => {
			const source = (await readModel<{ targets: ReadTarget[] }>('/targets')).targets.find((item) =>
				[item.upstream, item.issue_repository].some((repository) =>
					repository.toLowerCase() === `${owner}/${repo}`.toLowerCase()));
			if (!source) throw new ApiError(404, 'Target is unavailable.');
            return readTarget(source);
		});
	},
    /** Read current allowlisted settings independently from target task/index loading. */
    targetConfiguration: (owner: string, repo: string) =>
        cached(`configuration:${path(owner, repo)}`, async (): Promise<TargetConfiguration> => {
            const source = await readModel<ReadTargetConfiguration>(`/targets/${path(owner, repo)}/configuration`);
            const configuration = targetConfigurationFromRead(source);
            remember({ profiles: configuration.profiles });
            return configuration;
        }),
	/** Load a target's Actions runs only when their tab is opened. */
	targetRuns: (owner: string, repo: string) =>
		cached(`runs:${path(owner, repo)}`, async (): Promise<TargetRuns> => {
			const rows = await readIndex(owner, repo, 'run');
			return { runs: runsFromRead(rows), message: null, cache: rows.cache } satisfies TargetRuns;
		}),
	async task(owner: string, repo: string, issue: number): Promise<{ task: Task; target: Target; issueWriter: boolean }> {
		return readTaskView(owner, repo, issue);
	},
    /** An issue-addressed view does not need an enrolled task. */
    issue: async (owner: string, repo: string, issue: number): Promise<{ issue: IssueIntent; target?: Target; issueWriter: boolean }> => {
		const page = await readModel<{ issue: { document?: Record<string, unknown> }; task: ReadTask | null;
			consent: { entity: string; body: Record<string, unknown> }[];
			historical_turns: { deployment: string; source_id: string; stage: string; status: string }[];
			viewer: { tier: string } }>(`/issues/${path(owner, repo, issue)}`);
		const row = { item_id: String(issue), source_at: '', document: { number: issue, ...page.issue.document } };
		const source = (await readModel<{ targets: ReadTarget[] }>('/targets')).targets.find((item) =>
			[item.upstream, item.issue_repository].some((repository) => repository.toLowerCase() === `${owner}/${repo}`.toLowerCase()));
		const intent = issueFromIndex(row, `${owner}/${repo}`);
		intent.sponsorships = sponsorshipFromRead(page.consent ?? []);
		if (intent.sponsorships && page.viewer.tier !== 'writer') intent.sponsorships.scope = 'own';
		intent.historicalTurns = (page.historical_turns ?? []).map((turn) => ({
			deployment: turn.deployment, sourceId: turn.source_id, stage: turn.stage, status: turn.status
		}));
		return { issue: intent, target: source ? targetFromRead(source) : undefined,
			issueWriter: page.viewer.tier === 'writer' };
	},
	/** Summary reads survive navigation and refresh in the background when stale. */
	taskSummary(owner: string, repo: string, issue: number) {
		return cached(`task:${path(owner, repo, issue)}`, async () => {
			const result = await readTaskView(owner, repo, issue);
			remember({ profiles: result.target.profiles });
			return result;
		});
	},
	/** A standalone pull request review; follows the same task changes as an issue task. */
	review(owner: string, repo: string, pr: number) {
		return cached(`review:${path(owner, repo, pr)}`, async () => {
			const summary = (await readTasks(`${owner}/${repo}`)).find((item) =>
				item.kind === 'standalone_pr_review' && item.issue_number === pr);
            if (!summary) {
                const row = (await readHistorical(owner, repo, 'review')).find((row) => row.record.number === pr);
                if (!row) throw new ApiError(404, 'Review not found.');
                const view = historicalView(row) as ReviewView;
                const pull = (await readIndex(owner, repo, 'pull')).map((row) => pullFromIndex(row)).find((pull) => pull.number === pr);
                return { ...view, task: enrichReview(view.task, pull) };
            }
			const detail = await readModel<ReadTaskDetail>(`/tasks/${encodeURIComponent(summary.id)}`);
			const target = (await readModel<{ targets: ReadTarget[] }>('/targets')).targets.find((item) =>
				item.upstream.toLowerCase() === `${owner}/${repo}`.toLowerCase());
			if (!target) throw new ApiError(404, 'Target is unavailable.');
            if (detail.viewer.tier === 'writer') {
                const index = (await readIndex(owner, repo, 'pull')).find((row) => Number(row.document.number ?? row.item_id) === pr);
                if (index) detail.records = [...(detail.records ?? []).filter((record) => record.entity !== 'target_index'), { entity: 'target_index', body: { kind: 'pull', document: index.document } }];
            }
            const pull = (detail.records ?? []).find((record) => record.entity === 'target_index' && record.body.kind === 'pull');
            const indexed = pull ? pullFromIndex({ item_id: String(pr), source_at: '', document: pull.body.document as Record<string, unknown> }) : undefined;
            return { task: enrichReview(reviewFromRead(detail.task, detail), indexed), target: targetFromRead(target),
				issueWriter: detail.viewer.tier === 'writer' } satisfies ReviewView;
		});
	},
	/** A reviewer's complete report; a failed read means its stored evidence is missing or changed. */
	report: (owner: string, repo: string, number: number, id: string) =>
		cached(`report:${path(owner, repo, number)}/${encodeURIComponent(id)}`, () =>
			readTasks(`${owner}/${repo}`).then(async (tasks) => {
				const task = tasks.find((item) => item.kind === 'standalone_pr_review' && item.issue_number === number);
                if (!task) {
                    const row = (await readHistorical(owner, repo, 'review')).find((row) => row.record.number === number);
                    const report = row?.record.reports[id];
                    if (!report) throw new ApiError(404, 'Report not found.');
                    return report;
                }
				const detail = await readModel<ReadTaskDetail>(`/tasks/${encodeURIComponent(task.id)}`);
				const record = detail.records?.find((item) => item.entity === 'report'
					&& item.body.report_id === id && item.body.standalone_task_id === task.id);
				if (!record || record.body.status !== 'confirmed') throw new ApiError(404, 'Report not found.');
				const artifact = reportArtifact(record.body.body);
				const content = artifact.report as Report['content'] | undefined;
				if (!content || typeof content.summary !== 'string' || !Array.isArray(content.findings)
					|| !Array.isArray(content.dispositions)) throw new ApiError(502, 'Stored report is invalid.');
				const bytes = new TextEncoder().encode(String(record.body.body));
				const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)))
					.map((byte) => byte.toString(16).padStart(2, '0')).join('');
				return { report: {
					id, step: 'review', reviewer: String(artifact.reviewer ?? ''), model: '',
					round: Number(artifact.round) || null, head: String(artifact.head ?? ''),
					outcome: String(artifact.validation ?? ''), at: String(record.body.recorded_at ?? ''),
					kind: String(artifact.kind ?? 'standalone_pr_review'),
					title: String(content.headline ?? ''), details: {}, digest, artifacts: [], content
				} satisfies Report };
			})),
	/** Fetch only the selected phase, timeline or live PR data. */
	taskSection(task: Task, section: TaskSection) {
		const key = path(task.owner, task.repo, task.issue);
		return cached(`section:${key}:${section}`, async () => {
            if (task.historical) return { task };
            const view = await readTaskView(task.owner, task.repo, task.issue);
            return { task: view.task };
		}, task.revision ?? task.updatedAt);
	},
	turns: (owner: string, repo: string, issue: number) =>
		readTaskView(owner, repo, issue).then(async (view) => {
            const detail = view.task.historical ? await historicalTurns(owner, repo, issue) : await readModel<ReadTaskDetail>(`/tasks/${encodeURIComponent(view.task.id ?? '')}`);
            const turns = await turnsFromRead(detail, (turn, digest) => readModel<unknown>(
				`/tasks/${encodeURIComponent(detail.task.id)}/turns/${encodeURIComponent(turn)}/artifacts/${encodeURIComponent(digest)}`));
			return { task: view.task, turns };
		}),
	/** Load a selected turn's original archive lines through the writer-scoped Rust API. */
	turnTranscript: async (taskId: string, turnId: string): Promise<ReadTranscriptLine[]> => {
		const lines: ReadTranscriptLine[] = [];
		let cursor: number | null = null;
		const imported = turnId.startsWith('import:') ? turnId.slice('import:'.length).split(':') : null;
		try {
			do {
				const source = imported && imported.length === 2
					? `/imports/${encodeURIComponent(imported[0])}/turns/${encodeURIComponent(imported[1])}`
					: `/tasks/${encodeURIComponent(taskId)}/turns/${encodeURIComponent(turnId)}`;
				const route: string = `${source}/transcript`
					+ (cursor === null ? '' : `?cursor=${cursor}`);
				const page: ReadTranscriptPage = await readModel<ReadTranscriptPage>(route);
				lines.push(...page.lines);
				cursor = page.next_cursor;
			} while (cursor !== null);
		} catch (error) {
			if (!(error instanceof ApiError && error.status === 404)) throw error;
		}
		return lines;
	},
	/** Load durable runner identities and their current indexed workflow runs. */
	turnRuns: async (owner: string, repo: string, issue: number, identifier: string): Promise<TurnRuns> => {
		const view = await readTaskView(owner, repo, issue);
        if (view.task.historical) {
            const detail = await historicalTurns(owner, repo, issue);
            const turn = (await turnsFromRead(detail, async () => null)).find((turn) => turn.id === identifier);
            if (!turn?.run.id) return { runs: [], message: 'No workflow run was recorded for this imported turn.' };
            const indexed = await readIndex(view.target.owner, view.target.repo, 'run');
            const source = indexed.find((row) => Number(row.document.id) === turn.run.id && Number(row.document.attempt ?? row.document.run_attempt ?? 1) === (turn.run.attempt ?? 1))?.document ?? {};
            return { runs: [{ id: turn.run.id, attempt: turn.run.attempt ?? 1,
                url: String(source.html_url ?? `https://github.com/${view.target.fork}/actions/runs/${turn.run.id}`),
                workflow: String(source.name ?? ''), status: String(source.status ?? ''),
                conclusion: source.conclusion == null ? null : String(source.conclusion),
                session: turn.run.runner ?? '', association: 'assigned', jobs: null }], message: null };
        }
        const detail = await readModel<ReadTaskDetail>(`/tasks/${encodeURIComponent(view.task.id ?? '')}`);
        const runners = Array.isArray(detail.history?.runners) ? detail.history.runners as Record<string, unknown>[] : [];
		const owned = runners.filter((runner) => runner.turn_id === identifier && runner.run_id != null);
		if (!owned.length) return { runs: [], message: 'No workflow run was recorded for this turn.' };
		const indexed = await readIndex(view.target.owner, view.target.repo, 'run');
		return {
			runs: owned.map((runner) => {
				const id = Number(runner.run_id);
				const row = indexed.find((item) => Number(item.document.id) === id && Number(item.document.attempt ?? item.document.run_attempt ?? 1) === 1);
				const source = row?.document ?? {};
				return {
					id, attempt: Number(source.attempt ?? source.run_attempt ?? 1),
					url: String(source.html_url ?? `https://github.com/${view.target.fork}/actions/runs/${id}`),
					workflow: String(source.name ?? source.workflow_id ?? ''),
					status: String(source.status ?? runner.dispatch_status ?? ''),
					conclusion: source.conclusion == null ? null : String(source.conclusion),
					session: String(runner.session_id ?? ''), association: 'dispatched' as const,
					jobs: null
				};
			}), message: indexed.length ? null : 'Workflow run details are unavailable from the current index.'
		};
	},
	/** The user's ordered lists alone. */
	credentialListing: () => request<CredentialListing>('GET', '/api/me/credentials'),
	/** The user's ordered lists, with the targets whose profiles a filter can name. */
	async credentials(): Promise<CredentialListing & { targets: Target[] }> {
		const [result, overview] = await Promise.all([
			api.credentialListing(),
			session.targets.length ? Promise.resolve({ targets: session.targets }) : readOverview()
		]);
		return { ...result, targets: overview.targets };
	},
	sponsorships: async () => {
        return sponsorshipsFromRead(await readModel<Parameters<typeof sponsorshipsFromRead>[0]>('/me/sponsorships'));
	},
	/** Sponsor setup and live link telemetry; never cached, since connections change. */
	relays: () => request<RelayOverview>('GET', '/api/me/relays'),
	/** The device name and exact routes a displayed Sponsor code registered. */
	pendingRelay: (code: string) => request<RelayPending>('POST', '/api/me/credentials/relay/pending', { code }),
	logoutStatus: () => request<{ remote: string }>('GET', '/auth/logout-status'),
	operator: () => readModel<LiveOperatorStatus>('/operator'),
	/** Synchronous index for the command palette, from what has been loaded so far. */
	index: () => ({ targets: session.targets, tasks: session.tasks })
};

export const actions = {
	/** Sends the command; Concurro posts it on the issue as the user's command. Returns toast text. */
	async command(task: IssueRef, command: Command, arg = ''): Promise<string> {
		const argument = (['approve', 'retry', 'sponsor', 'withdraw', 'funding'].includes(command)) && arg ? arg : undefined;
		return sendCommand(task, command, argument);
	},
	/** Sends a command for a standalone review, addressed by its pull request number. Returns toast text. */
	async reviewCommand(task: IssueRef, command: ReviewCommand, arg = ''): Promise<string> {
		return sendCommand(task, command, arg || undefined, true);
	},
	addCredential: (type: CredentialTypeId, policy: CredentialPolicy, secret: CredentialSecret) =>
		mutate<CredentialEntry>('POST', '/api/me/credentials', { type, ...policy, ...secret }),
	/** Approve the Sponsor's exact selected route set. */
	addRelay: (code: string, routes: string[], policy: CredentialPolicy) =>
		mutate<{ entries: Record<string, CredentialEntry> }>('POST', '/api/me/credentials/relay', { code, routes, ...policy }),
	/** Rename, enable or refilter one entry at the revision last read; its token is untouched. */
	editCredential: (entry: CredentialEntry, changes: Partial<CredentialPolicy & { enabled: boolean }>) =>
		mutate<CredentialEntry>('PATCH', `/api/me/credentials/${entry.id}`, { revision: entry.revision, ...changes }),
	replaceCredential: (entry: CredentialEntry, secret: CredentialSecret) =>
		mutate<CredentialEntry>('PUT', `/api/me/credentials/${entry.id}/secret`, { revision: entry.revision, ...secret }),
	/** Replace a paired device's approvals, one entry per route the new code registered. */
	replaceDevice: (entries: CredentialEntry[], code: string) =>
		mutate<{ entries: Record<string, CredentialEntry> }>('PUT', '/api/me/credentials/relay/device', { code, entries: entries.map((entry) => ({ id: entry.id, revision: entry.revision })) }),
	/** Set one provider's exact priority order at the list revision last read. */
	reorderCredentials: (list: CredentialList, entries: string[]) =>
		mutate<CredentialList>('PUT', `/api/me/credentials/order/${list.provider}`, { revision: list.revision, entries }),
	removeCredential: (entry: CredentialEntry) =>
		request<CredentialEntry>('DELETE', `/api/me/credentials/${entry.id}?revision=${entry.revision}`),
	async signOut(): Promise<{ remote: string }> {
        const result = await request<{ remote: string }>('POST', '/auth/logout');
        clearTaskCache();
        session.me = { login: '', name: '' };
        session.targets = []; session.tasks = []; session.issues = []; session.profiles = {};
        return result;
    }
};
