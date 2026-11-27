import type { ActionsRun, ActivityItem, Budget, CiStatus, Finding, IndexedPullRequest, IssueIntent, ReviewSummary, ReviewTask, Sponsorship, SponsorshipList, Stage, Target, TargetConfiguration, Task, TaskView, ReviewView, TimelineEvent, Turn } from '#lib/types.ts';
import type { ReadHistorical, ReadIndexRow, ReadTarget, ReadTargetConfiguration, ReadTask, ReadTaskDetail } from './read-model.ts';

/** Treat missing or malformed optional source fields as absent. */
const object = (value: unknown): Record<string, unknown> =>
	value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const string = (value: unknown): string => typeof value === 'string' ? value : '';
const integer = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0;
const budget = (value: unknown): Budget => ({ used: integer(object(value).used), max: integer(object(value).max) });
const array = (value: unknown): Record<string, unknown>[] => Array.isArray(value) ? value.map(object) : [];
const text = (value: unknown): string => typeof value === 'string' ? value : value == null ? '' : JSON.stringify(value, null, 2);
const base64Text = (value: unknown): string => {
	if (typeof value !== 'string' || !value) return '';
	try { return new TextDecoder().decode(Uint8Array.from(atob(value), (character) => character.charCodeAt(0))); }
	catch { return ''; }
};

/** Decode legacy SQLite JSON columns while keeping non-JSON text intact. */
function jsonDocument(value: unknown): unknown {
    if (typeof value !== 'string') return value;
    try { return JSON.parse(value); } catch { return value; }
}

/** Convert a retained Python epoch timestamp or Rust timestamp to display time. */
function sourceTime(value: unknown): string {
    return typeof value === 'number' && Number.isFinite(value) ? new Date(value * 1000).toISOString() : string(value);
}

/** Split a retained prompt document into the existing diagnostic sections. */
function promptParts(value: unknown): Turn['prompt'] {
	let document = value;
	if (typeof value === 'string') {
		try { document = JSON.parse(value); }
		catch { return { instructions: value, snapshot: '', schema: '', untrusted: '' }; }
	}
	const prompt = object(document);
	return {
		instructions: text(prompt.instructions), snapshot: text(prompt.repository_snapshot),
		schema: text(prompt.response_schema), untrusted: text(prompt.untrusted_context)
	};
}

/** Extract an Actions run number from a retained session or status event. */
function runId(value: unknown): number | null {
	if (typeof value === 'number') return Number.isSafeInteger(value) && value > 0 ? value : null;
	if (typeof value !== 'string') return null;
	const match = value.match(/(?:^|\/runs\/)(\d+)(?:\/\d+)?$/);
	return match ? Number(match[1]) : null;
}

/** Use the retained provider slots and the viewer's own consent receipts. */
export function sponsorshipFromRead(records: { entity: string; body: Record<string, unknown> }[]): Sponsorship | undefined {
	const state = records.find((record) => record.entity === 'consent_state')?.body;
	const facts = records.filter((record) => ['consent', 'consent_removal', 'standalone_funding', 'standalone_funding_removal'].includes(record.entity));
	if (!state && !facts.length) return undefined;
	const action = (record: { entity: string; body: Record<string, unknown> }) => {
        if (record.entity.includes('removal')) return 'withdraw';
        const value = object(record.body.fact).action;
        if (typeof value === 'string') return value.toLowerCase();
        const kind = Object.keys(object(value))[0];
        return kind ? kind.toLowerCase() : string(object(record.body.fact).command) || 'consent';
    };
    const slots = object(state?.slots) as Sponsorship['slots'];
	const funding = object(state?.provider_funding) as Sponsorship['provider_funding'];
	return {
		status: state ? 'confirmed' : 'pending',
		slots, provider_funding: funding,
		history: facts.map((record) => ({
			transition: action(record),
            provider: string(record.body.provider), reason: string(object(record.body.fact).reason) || action(record)
		})),
		facts: facts.map((record) => ({
			actor_id: String(object(object(record.body.fact).actor).id ?? ''),
			provider: string(record.body.provider) as 'anthropic' | 'openai' | 'google',
			command: action(record)
		}))
	};
}

/** Preserve current own consent and historical debits on the personal sponsorship page. */
export function sponsorshipsFromRead(page: { facts: { entity: string; repository: string; number: number; body: Record<string, unknown> }[];
    charged_calls?: { id?: string; repository: string; number: number; title?: string; kind: string; provider: string; sponsor: string; calls: number; profile?: string; route?: string; version?: number }[];
    unavailable?: { repository: string; number: number; reason: string }[] }): SponsorshipList {
    const issues = new Map<string, IssueIntent>();
    for (const row of [...page.facts, ...(page.charged_calls ?? [])]) {
        const key = `${row.repository}#${row.number}`;
        if (!issues.has(key)) {
            const [owner, repo] = row.repository.split('/');
            issues.set(key, { owner, repo, issue: row.number, title: 'title' in row && row.title || `Issue #${row.number}`, author: '', labels: [], updatedAt: '' });
        }
    }
    for (const [key, issue] of issues) {
        const facts = page.facts.filter((fact) => `${fact.repository}#${fact.number}` === key);
        const projection: Sponsorship = sponsorshipFromRead(facts) ?? { status: 'unknown', slots: {}, scope: 'own' };
        projection.charged_calls = (page.charged_calls ?? []).filter((row) => `${row.repository}#${row.number}` === key).map((row) => ({
            id: row.id || `${key}:${row.provider}`, profile: row.profile, route: row.route, version: row.version, kind: 'contributed', provider: row.provider as 'openai' | 'anthropic' | 'google', sponsor: row.sponsor, calls: row.calls
        }));
        issue.sponsorships = projection;
    }
    return Object.assign([...issues.values()], { usageUnavailable: page.unavailable ?? [] });
}

/** Render recorded turn outcomes from the Rust source, without inferring running work from a missing result. */
export function activityFromRead(events: Record<string, unknown>[]): ActivityItem[] {
    return events.map((event) => {
        const [owner, repo] = string(event.repository).split('/');
        const outcome = string(event.outcome);
        const status = string(event.status);
        const verb = ['ok', 'succeeded'].includes(outcome) ? 'finished' : outcome ? `ended as ${outcome}`
            : status === 'running' ? 'is running' : ['queued', 'ready', 'sending'].includes(status) ? 'is queued' : `ended as ${status || 'unknown'}`;
        return { id: string(event.turn), at: string(event.at), actor: string(event.actor) || 'Concurro',
            text: `${verb} the ${string(event.stage)} turn`, task: { owner, repo, issue: integer(event.issue) } };
    }).filter((event) => event.at && event.task.owner && event.task.repo);
}

/** Normalize the reader's own-only receipts to the same consent view. */
function taskSponsorship(detail?: ReadTaskDetail): Sponsorship | undefined {
	const records = detail?.records ?? detail?.own_consent?.map((body) => ({
		entity: body.slots ? 'consent_state' : 'consent', body
	})) ?? [];
	const sponsorship = sponsorshipFromRead(records);
	if (sponsorship && !detail?.records) sponsorship.scope = 'own';
	return sponsorship;
}

/** Keep the source finding's recorded status and location in the existing ledger. */
function findingFromRead(source: Record<string, unknown>, round = 0): Finding {
	const finding = object(source.finding);
	return {
		id: string(source.id) || string(source.finding_id), raisedBy: string(source.reviewer_id),
		raisedRound: integer(source.round) || round,
		status: (['open', 'fixed', 'obsolete', 'withdrawn'].includes(string(source.status)) ? source.status : 'open') as Finding['status'],
		severity: (['critical', 'high', 'medium', 'low'].includes(string(finding.severity)) ? finding.severity : 'medium') as Finding['severity'],
		title: string(finding.title), detail: string(finding.detail),
		path: string(finding.path), line: integer(finding.line) || integer(finding.start_line),
		thread: string(source.thread_node_id)
	};
}

/** Decode the JSON body retained after the report artifact's identity marker. */
export function reportArtifact(value: unknown): Record<string, unknown> {
	if (typeof value !== 'string' || !value.startsWith('<!-- concurro:task-report:')) return {};
	const separator = value.indexOf('\n');
	if (separator < 0) return {};
	try { return object(JSON.parse(value.slice(separator + 1))); }
	catch { return {}; }
}

/** Present a configured target through the existing navigation and task pages. */
export function targetFromRead(source: ReadTarget): Target {
	const [owner, repo] = source.upstream.split('/');
	return {
		owner, repo, fork: source.fork, issueRepositories: [source.issue_repository],
		description: '', mode: 'manual', defaultBranch: '', roster: [],
		config: JSON.stringify({ upstream: source.upstream, issue_repository: source.issue_repository, fork: source.fork }, null, 2), writer: true
	};
}

/** Keep current configuration separate from task-pinned history and identity lists. */
export function targetConfigurationFromRead(source: ReadTargetConfiguration): TargetConfiguration {
    return {
        mode: source.mode, defaultBranch: source.default_branch,
        roster: source.roster, profiles: source.profiles,
        config: JSON.stringify(source.settings, null, 2), source: source.source
    };
}

/** Convert one durable issue-list row into the unenrolled issue view. */
export function issueFromIndex(source: ReadIndexRow, repository: string): IssueIntent {
	const document = object(source.document.document ?? source.document);
	const [owner, repo] = repository.split('/');
	const labels = Array.isArray(document.labels) ? document.labels.map((item) =>
		string(typeof item === 'string' ? item : object(item).name)).filter(Boolean) : [];
	const stages = [...new Set(labels.filter((label) => label.startsWith('concurro:stage:'))
		.map((label) => label.slice('concurro:stage:'.length).replaceAll('-', '_')).filter(Boolean))];
	return {
		workflowStage: stages.length === 1 ? stages[0] : undefined,
		owner, repo, issue: integer(document.number) || Number(source.item_id), state: string(document.state), title: string(document.title) || `Issue #${source.item_id}`,
		author: string(object(document.user).login), labels,
		updatedAt: string(document.updated_at) || source.source_at, body: string(document.body)
	};
}

/** Preserve retained PR metadata for the same table presentation as active work. */
export function pullFromIndex(source: ReadIndexRow, issues: IssueIntent[] = []): IndexedPullRequest {
	const document = object(source.document.document ?? source.document);
	const branch = string(object(document.head).ref) || string(document.ref);
	// Python's service.github_reads.TASK_BRANCH uses this exact contribution identity.
	const match = /^concurro\/issue-([1-9][0-9]*)-[0-9a-f]+$/.exec(branch);
	const issue = match ? issues.find((item) => item.issue === Number(match[1])) : undefined;
	return {
		issue: issue ? { owner: issue.owner, repo: issue.repo, issue: issue.issue } : undefined,
		workflowStage: issue?.workflowStage,
		number: integer(document.number) || Number(source.item_id),
		title: string(document.title) || `Pull request #${source.item_id}`,
		state: document.merged_at || document.merged === true ? 'merged' : string(document.state) || (typeof document.open === 'boolean' ? document.open ? 'open' : 'closed' : 'unknown'),
        ci: ciFromRead(document.check_runs ?? document.runs),
        additions: typeof document.additions === 'number' ? document.additions : null,
        deletions: typeof document.deletions === 'number' ? document.deletions : null,
        draft: document.draft === true,
        branch, baseBranch: string(object(document.base).ref), baseSha: string(object(document.base).sha),
		headSha: string(object(document.head).sha) || string(document.sha),
		updatedAt: string(document.updated_at) || source.source_at
	};
}

/** Format structured planner evidence with the same sections as the previous projector. */
function planMarkdown(report: Record<string, unknown>): string {
    if (typeof report.plan === 'string') return report.plan;
    const parts = [string(report.summary)];
    for (const [title, key] of [['Steps', 'steps'], ['Files', 'files'], ['Tests', 'tests'], ['Questions', 'questions']]) {
        const items = report[key];
        if (Array.isArray(items) && items.length) parts.push(`### ${title}\n${items.map((item) => {
            const value = object(item);
            return `- ${typeof item === 'string' ? item : string(value.path) || string(value.description) || string(value.text) || string(value.summary) || text(item)}`;
        }).join('\n')}`);
    }
    return parts.filter(Boolean).join('\n\n');
}

/** Match the previous Python rollup: unfinished checks win over failed checks. */
export function ciFromRead(value: unknown): CiStatus {
    if (!Array.isArray(value)) return 'unknown';
    if (!value.length) return 'none';
    const checks = value.map(object);
    if (checks.some((check) => check.status !== 'completed')) return 'pending';
    if (checks.some((check) => ['failure', 'timed_out', 'cancelled', 'action_required'].includes(string(check.conclusion)))) return 'failing';
    return 'passing';
}

/** Attach current GitHub metadata without replacing the durable workflow stage. */
export function enrichTask(task: Task, issues: IssueIntent[], pulls: IndexedPullRequest[]): Task {
    const issue = issues.find((item) => item.issue === task.issue && item.owner.toLowerCase() === task.owner.toLowerCase() && item.repo.toLowerCase() === task.repo.toLowerCase());
    const pull = task.pr ? pulls.find((item) => item.number === task.pr?.number)
        : pulls.filter((item) => item.issue?.issue === task.issue).sort((a, b) => Number(b.state === 'open') - Number(a.state === 'open') || b.updatedAt.localeCompare(a.updatedAt))[0];
    return { ...task,
        ...(issue ? { title: issue.title, author: issue.author, labels: issue.labels, body: issue.body, updatedAt: issue.updatedAt } : {}),
        pr: pull ? { number: pull.number, title: pull.title, branch: pull.branch, headSha: pull.headSha.slice(0, 7),
            ci: pull.ci, additions: pull.additions, deletions: pull.deletions, ready: pull.state === 'open' && !pull.draft, state: pull.state } : task.pr ? { ...task.pr, ci: 'unknown', additions: null, deletions: null } : undefined
    };
}

/** Mark a verified legacy view as read-only while retaining its recorded phase evidence. */
export function historicalView(source: ReadHistorical): TaskView | ReviewView {
    return { ...source.record.view, issueWriter: false, target: { ...source.record.view.target, writer: false },
        task: { ...source.record.view.task, historical: { deployment: source.deployment,
            observedAt: source.observed_at, provenance: source.record.provenance },
            sponsorships: { status: 'historical', slots: {}, usage_status: source.record.usage?.status ?? 'unavailable',
                charged_calls: source.record.usage?.charged_calls ?? [] } }
    } as TaskView | ReviewView;
}

/** Build the existing task page from the canonical task snapshot and safe summary. */
export function taskFromRead(source: ReadTask, detail?: ReadTaskDetail): Task {
	const [owner, repo] = source.repository.split('/');
	const history = object(detail?.history);
	const snapshot = object(detail?.records?.find((record) => record.entity === 'contribution_task')?.body.snapshot);
	const plan = object(snapshot.plan);
	const rawPlan = object(plan.body);
	const planId = string(plan.id) || source.plan_id || '';
	const budgets = object(snapshot.budgets);
	const pull = object(snapshot.pull_request);
	const prUrl = string(pull.url) || source.pull_request || '';
	const prNumber = integer(pull.number) || integer(prUrl.match(/\/pull\/(\d+)/)?.[1] ? Number(prUrl.match(/\/pull\/(\d+)/)?.[1]) : 0);
    const stage = source.stage as Stage;
    const state = object(history.state);
    const stageNames: Record<string, Stage> = { Intake: 'intake', Plan: 'plan', PlanQc: 'plan_qc', Implement: 'implement', Publish: 'publish', Review: 'review', Gates: 'gates' };
    const retryStage = stageNames[string(state.retry_stage)] ?? string(state.retry_stage) as Stage;
    const questions = array(history.attempts).filter((item) => object(item.report).accepted === true)
        .flatMap((item) => Array.isArray(object(object(item.report).raw_report).questions) ? object(object(item.report).raw_report).questions as unknown[] : []).map(string).filter(Boolean);
    const approval = array(history.approvals).at(-1);
	const updatedAt = source.updated_at || '';
	const plans = array(history.plans).filter((item) => item.accepted === true).map((item, index) => {
		const report = object(item.report);
		return {
			id: string(item.plan_id), version: index + 1, createdAt: string(item.recorded_at),
			summary: string(report.summary) || string(report.headline), body: planMarkdown(report)
		};
	});
	if (planId && !plans.some((item) => item.id === planId)) plans.push({
		id: planId, version: plans.length + 1, createdAt: updatedAt,
		summary: string(rawPlan.summary) || string(rawPlan.headline),
		body: planMarkdown(rawPlan)
	});
	const intake = array(history.attempts).filter((item) => item.operation === 'intake' && object(item.report).accepted === true)
		.map((item) => {
			const report = object(object(item.report).raw_report);
			const remarks = report.remarks ?? report.concerns;
			return {
				agent: string(item.id), profile: '', decision: string(report.decision) as Task['intake'][number]['decision'],
				risk: string(report.risk), rationale: string(report.rationale),
				remarks: Array.isArray(remarks) ? remarks.map(string) : [], at: string(item.admitted_at)
			};
		});
	const designReview = array(history.design).map((batch) => ({
		generation: integer(batch.generation), phase: integer(batch.phase) || undefined, planId: string(batch.plan_id), at: string(batch.recorded_at) || string(batch.opened_at),
		reviews: array(batch.seats).map((seat) => ({
			agent: string(seat.reviewer_id), profile: string(object(seat.identity).profile),
			verdict: (string(object(seat.report).decision) || 'pending') as Task['designReview'][number]['reviews'][number]['verdict'],
			objections: array(object(seat.report).objections).map((objection) => ({
				id: string(objection.id), text: string(objection.detail) || string(objection.text),
                resolved: array(history.objections).find((item) => item.id === objection.id)?.resolved as boolean | undefined
			}))
		}))
	}));
	const rounds = array(history.pr_reviews).map((batch) => ({
		round: integer(batch.round), headSha: string(batch.head), at: string(batch.recorded_at),
		votes: array(batch.seats).map((seat) => ({
			agent: string(seat.reviewer_id), profile: '',
			verdict: (string(object(seat.report).verdict) || 'pending') as Task['rounds'][number]['votes'][number]['verdict']
		}))
	}));
	const timeline: TimelineEvent[] = [
		...array(history.requests).map((item) => ({
			id: string(item.id), at: string(item.source_at), kind: 'command' as const,
			actor: string(object(item.actor).login), text: `${text(item.kind)}: ${string(item.status)}`
		})),
		...array(history.attempts).map((item) => ({
			id: string(item.id), at: string(item.admitted_at), kind: 'turn' as const,
			actor: string(item.operation), text: `${string(item.operation)}: ${string(item.status)}`
		}))
	].sort((a, b) => a.at.localeCompare(b.at));
	return {
		id: source.id, revision: String(source.revision), owner, repo, issue: source.issue_number,
		title: source.title || string(snapshot.title) || `Issue #${source.issue_number}`,
        author: source.author || string(object(snapshot.author).login), labels: [], stage,
        body: string(object(state.requirements).body),
        question: stage === 'clarify' ? questions.join('\n') : undefined,
        approvedPlanId: string(approval?.plan_id) || undefined,
        completion: object(history.terminal_pr).merged === true ? { kind: 'observed_external',
            mergeSha: string(object(history.terminal_pr).merge_commit_sha), handedOff: object(history.terminal_pr).gates_verified === true,
            at: string(object(history.terminal_pr).recorded_at) } : undefined,
        phaseRecords: [intake.length > 0, plans.length > 0, designReview.length > 0, !!prNumber, rounds.length > 0, !!history.terminal_pr],
        atStage: retryStage || (['merged', 'observed_merged', 'ready'].includes(stage) ? 'gates' : stage), mode: source.mode === 'autonomous' ? 'autonomous' : 'manual',
		alert: {
			tone: stage === 'blocked' || stage === 'escalated' ? 'warning' : 'note',
			title: source.reason || stage.replaceAll('_', ' '),
			body: source.reason || 'Current durable task state.'
		},
		intake, plans,
		currentPlan: planId ? { id: planId } : undefined,
		designReview, rounds, findings: array(history.review_findings).map((finding) => findingFromRead(finding)),
		sponsorships: taskSponsorship(detail) ?? sponsorshipFromRead(source.consent ?? []),
		budgets: {
			modelCalls: budget(budgets.model_calls), fixRounds: budget(budgets.fix_rounds),
			planRevisions: budget(budgets.plan_revisions)
		},
		timeline, enrolledAt: string(object(snapshot.enrollment).source_at) || updatedAt, updatedAt,
		pr: prNumber ? {
			number: prNumber, title: string(pull.title), branch: string(pull.branch),
			headSha: string(pull.head_sha), ci: 'unknown', additions: null, deletions: null,
			ready: stage === 'ready'
		} : undefined
	};
}

/** Convert one standalone review summary into a list row. */
export function reviewSummaryFromRead(source: ReadTask): ReviewSummary {
	const [owner, repo] = source.repository.split('/');
	return {
		owner, repo, pr: source.issue_number, title: source.title || `Pull request #${source.issue_number}`,
		open: source.stage !== 'closed', draft: false, branch: '', headSha: '', ci: 'unknown',
		updatedAt: source.updated_at || ''
	};
}

/** Fill current PR observations without replacing the reviewed snapshot or reports. */
export function enrichReview(task: ReviewTask, pull?: IndexedPullRequest): ReviewTask {
    if (!pull) return { ...task, observed: { ...task.observed, ci: 'unknown', additions: null, deletions: null } };
    return { ...task, title: pull.title, updatedAt: pull.updatedAt,
        observed: { head: pull.headSha, baseRef: pull.baseBranch, baseTip: pull.baseSha, title: pull.title,
            draft: pull.draft, open: pull.state === 'open', merged: pull.state === 'merged', ci: pull.ci,
            additions: pull.additions, deletions: pull.deletions },
        changedSinceReview: pull.headSha !== task.snapshot.head || pull.baseSha !== task.snapshot.baseTip
    };
}

/** Use the same current PR rollup for live and historical standalone list rows. */
export function enrichReviewSummary(summary: ReviewSummary, pull?: IndexedPullRequest): ReviewSummary {
    return pull ? { ...summary, title: pull.title, branch: pull.branch, headSha: pull.headSha.slice(0, 7),
        open: pull.state === 'open', draft: pull.draft, ci: pull.ci, additions: pull.additions,
        deletions: pull.deletions, updatedAt: pull.updatedAt } : { ...summary, ci: 'unknown', additions: null, deletions: null };
}

/** Convert the current standalone review snapshot into its existing command page. */
export function reviewFromRead(source: ReadTask, detail: ReadTaskDetail): ReviewTask {
	const [owner, repo] = source.repository.split('/');
	const history = object(detail.history);
	const row = object(detail.records?.find((record) => record.entity === 'standalone_review')?.body);
	const frozen = object(row.snapshot);
	const index = object(detail.records?.find((record) =>
		record.entity === 'target_index' && object(record.body).kind === 'pull')?.body.document);
	const head = string(frozen.head);
	const currentHead = string(object(index.head).sha) || head;
    const currentBase = string(object(index.base).sha) || string(frozen.base_tip);
	const round = integer(row.round);
	const updatedAt = source.updated_at || '';
	const reports = (detail.records ?? []).filter((record) => record.entity === 'report'
		&& record.body.status === 'confirmed'
		&& string(record.body.standalone_task_id) === source.id).map((record) => {
		const artifact = reportArtifact(record.body.body);
		return {
			id: string(record.body.report_id), step: 'review', reviewer: string(artifact.reviewer),
			model: '', round: integer(artifact.round) || null,
			head: string(artifact.head) || head,
			outcome: string(artifact.validation), at: string(record.body.recorded_at)
		};
	});
	const reviewRounds = array(history.rounds);
	const reviewAttempts = array(history.attempts);
    const reviewersForRound = (number: number) => [...new Map(reviewAttempts.filter((attempt) => integer(attempt.round) === number)
        .map((attempt) => [string(attempt.reviewer_id), attempt])).values()].map((attempt) => ({
            reviewer: string(attempt.reviewer_id), verdict: string(object(attempt.validated_report).verdict) || 'pending',
            reportId: reports.find((report) => report.reviewer === string(attempt.reviewer_id) && report.round === number)?.id ?? null, model: ''
        }));
	const currentCheck = array(history.checks).at(-1);
	return {
		kind: 'standalone_pr_review', owner, repo, pr: source.issue_number,
		title: source.title || string(frozen.title) || `Pull request #${source.issue_number}`,
		author: source.author || string(frozen.author), stage: source.stage,
		active: ['queued', 'review', 'publishing'].includes(source.stage),
		alert: { tone: source.stage === 'blocked' ? 'warning' : 'note',
			title: source.reason || source.stage, body: source.reason || 'Current durable review state.' },
		round, snapshot: {
			head, base: string(frozen.merge_base), baseRef: string(frozen.base_ref),
			baseTip: string(frozen.base_tip), title: string(frozen.title)
		},
		observed: {
			head: currentHead, baseRef: string(object(index.base).ref) || string(frozen.base_ref),
			baseTip: currentBase,
			title: string(index.title) || string(frozen.title), draft: index.draft === true,
			open: index.state !== 'closed', merged: index.merged === true || !!index.merged_at
		},
		changedSinceReview: !!head && (currentHead !== head || currentBase !== string(frozen.base_tip)),
		rounds: reviewRounds.map((item) => {
			const pinned = object(item.snapshot);
			const number = integer(item.number);
			return {
				round: number, head: string(pinned.head), base: string(pinned.merge_base),
				baseRef: string(pinned.base_ref), baseTip: string(pinned.base_tip),
				requestedBy: string(object(pinned.requested_by).login), requestedAt: string(pinned.requested_at),
				opened: string(item.opened_at), started: string(item.opened_at), completed: string(item.completed_at),
				outcome: string(item.status), cancelled: item.status === 'cancelled',
                reviewers: reviewersForRound(number)
			};
		}), findings: array(history.findings).map((finding) => findingFromRead(finding)), reports,
		budgets: { modelCalls: { used: integer(row.used_model_calls), max: integer(object(frozen.configuration).max_model_calls) } },
		check: { round: currentCheck ? integer(currentCheck.round) : null,
			attempt: currentCheck ? integer(currentCheck.attempt) : null,
			published: !!currentCheck?.run_id, pending: !!currentCheck && !currentCheck.completed,
			completed: currentCheck?.completed === true },
		sponsorships: taskSponsorship(detail) ?? sponsorshipFromRead(source.consent ?? []),
		enrolledAt: string(row.enrolled_at) || updatedAt, updatedAt, revision: String(source.revision)
	};
}

/** Resolve live turn artifacts while retaining baseline and imported diagnostics. */
export async function turnsFromRead(
	detail: ReadTaskDetail, readArtifact: (turn: string, digest: string) => Promise<unknown>
): Promise<Turn[]> {
	const attempts = array(object(detail.history).attempts);
	const ordinal = new Map(attempts.map((attempt, index) => [string(attempt.id), index + 1]));
	const live = await Promise.all((detail.records ?? []).filter((record) => record.entity === 'turn').map(async (record, index) => {
		const body = object(record.body);
		const submitted = object(body.submitted);
		const status = object(body.status_snapshot);
		const finished = object(body.finished);
		const attempt = attempts.find((item) => string(item.id) === string(body.turn_id)) ?? {};
		const result = object(body.result);
		const operation = string(body.operation) || string(submitted.stage);
		const role = string(submitted.role) || ({ plan: 'planner', plan_qc: 'plan_reviewer', review: 'pr_reviewer', implement: 'implementer' } as Record<string, string>)[operation] || 'triage';
		const sessions = array(body.runner_sessions);
		const firstRun = sessions.find((session) => runId(session.run_id));
		const runner = object(status.runner);
		const promptDigest = string(object(submitted.prompt).sha256);
		const responseDigest = string(object(finished.response).sha256);
		const [promptArtifact, responseArtifact] = await Promise.all([
			promptDigest && !body.prompt_body_base64 ? readArtifact(string(body.turn_id), promptDigest) : undefined,
			responseDigest && !body.result_raw_base64 && result.response == null
				? readArtifact(string(body.turn_id), responseDigest) : undefined
		]);
		const prompt = promptParts(base64Text(body.prompt_body_base64) || promptArtifact);
		const resultText = result.response != null ? text(result.response)
			: responseArtifact != null ? text(responseArtifact) : base64Text(body.result_raw_base64);
		const validation = object(attempt.report).validation_error || object(body.standalone).failure_reason || finished.reason;
		const rawOutcome = string(result.outcome) || string(finished.outcome) || string(body.status);
		const outcome = rawOutcome === 'succeeded' ? 'ok' : rawOutcome === 'unknown' ? 'uncertain' : rawOutcome;
		const elapsed = finished.elapsed_seconds;
		const started = string(status.started_at);
		const submittedAt = string(submitted.submitted_at) || string(body.admitted_at);
		return {
			id: string(body.turn_id), n: ordinal.get(string(body.turn_id)) ?? index + 1,
			stage: (string(submitted.stage) || operation) as Stage,
			role: role as Turn['role'], agent: string(submitted.role) || role,
			profile: string(submitted.profile),
			outcome: (['ok', 'failed', 'lost', 'timed_out', 'terminated', 'queue_expired'].includes(outcome) ? outcome : 'uncertain') as Turn['outcome'],
			startedAt: submittedAt, queuedMs: started && submittedAt ? Math.max(0, Date.parse(started) - Date.parse(submittedAt)) : 0,
			durationMs: typeof elapsed === 'number' && Number.isFinite(elapsed) ? Math.max(0, elapsed * 1000) : 0,
			tokens: { input: null, cached: null, output: null },
			run: { id: runId(firstRun?.run_id) ?? runId(runner.run_id), attempt: integer(runner.run_attempt) || null,
				workflow: null, runner: string(firstRun?.session_id) || string(runner.session_id), jobs: null },
			prompt,
			transcript: [], response: resultText,
			validationErrors: validation ? [text(validation)] : []
		} satisfies Turn;
	}));
    const imported = (detail.records ?? []).filter((record) => record.entity === 'imported_turn')
        .map((record, index) => {
            const body = object(record.body);
            const source = object(body.source_record);
            const agent = object(jsonDocument(source.agent));
            const stage = string(body.stage) === 'develop' ? 'implement' : string(body.stage) || 'intake';
            const started = typeof source.started === 'number' ? source.started : null;
            const created = typeof source.created === 'number' ? source.created : null;
            const finished = typeof source.finished === 'number' ? source.finished : null;
            const workspace = object(jsonDocument(source.workspace));
            const outcome = string(source.outcome) || (['completed', 'finished'].includes(string(body.status)) ? 'uncertain' : string(body.status));
            return {
                id: `import:${string(body.deployment)}:${string(body.source_id)}`,
                n: live.length + index + 1, stage: stage as Stage,
                role: (string(source.role) || ({ intake: 'triage', plan: 'planner', plan_qc: 'plan_reviewer', implement: 'implementer', review: 'pr_reviewer' } as Record<string, string>)[stage] || 'triage') as Turn['role'],
                agent: string(agent.profile) || string(source.provider) || 'Python',
                profile: string(agent.profile) || string(source.provider), outcome: (['ok', 'failed', 'uncertain', 'lost', 'timed_out', 'terminated', 'queue_expired'].includes(outcome) ? outcome : 'uncertain') as Turn['outcome'],
                startedAt: sourceTime(started ?? created ?? source.submitted ?? source.started_at),
                queuedMs: started && created ? Math.max(0, (started - created) * 1000) : 0,
                durationMs: finished && started ? Math.max(0, (finished - started) * 1000) : Math.max(0, integer(source.elapsed_seconds) * 1000),
                tokens: { input: null, cached: null, output: null },
                run: { id: runId(body.serving_run), attempt: Number(string(body.serving_run).match(/\/(\d+)$/)?.[1]) || 1, workflow: null,
                    runner: string(body.serving_session), jobs: null },
                prompt: promptParts(source.prompt),
                session: body.session_scope ? { scope: string(body.session_scope), turn: integer(body.requested_turn) } : null,
                transcript: [], response: text(jsonDocument(source.response ?? source.result)), validationErrors: [],
                diff: workspace.error ? `Workspace extraction failed: ${string(workspace.error)}` : [
                    ...array(workspace.edits).map((edit) => `=== ${string(edit.path)}\n${text(edit.content)}`),
                    ...(Array.isArray(workspace.removed) ? workspace.removed.map((path) => `=== ${string(path)} (removed)`) : [])
                ].join('\n\n') || undefined
            } satisfies Turn;
        });
	return [...live, ...imported].sort((a, b) => a.n - b.n);
}

/** Show each run's latest retained attempt, with the newest work first. */
export function runsFromRead(rows: ReadIndexRow[]): ActionsRun[] {
	const latest = new Map<number, ActionsRun>();
	for (const row of rows) {
		const item = row.document;
		const id = integer(item.id) || Number(row.item_id.split('/')[0]);
		const attempt = integer(item.attempt) || integer(item.run_attempt) || 1;
		const previous = latest.get(id);
        const attributed = !!object(item.attribution).repository;
        if (previous?.task && !attributed || !attributed && (previous?.attempt ?? 0) > attempt || attributed && previous?.task && (previous.attempt ?? 0) > attempt) continue;
        const startedAt = string(item.run_started_at) || string(item.created_at) || row.source_at;
        const attribution = object(item.attribution);
        const [owner, repo] = string(attribution.repository).split('/');
        const task = owner && repo && integer(attribution.issue) ? { owner, repo, issue: integer(attribution.issue) } : null;
        const finished = item.status === 'completed' && typeof item.updated_at === 'string';
        const durationS = finished ? Math.max(0, (Date.parse(string(item.updated_at)) - Date.parse(startedAt)) / 1000) : 0;
		latest.set(id, {
			id, attempt, title: string(item.display_title) || string(item.name) || string(item.head_branch) || `Run #${id}`,
			status: (string(item.conclusion) || string(item.status) || 'queued') as ActionsRun['status'],
            kind: attribution.kind === 'review' ? 'review' : 'contribution',
            diagnostic: attribution.historical === true ? { deployment: string(attribution.deployment), sourceId: string(attribution.source_id) } : undefined,
            task, association: task ? string(attribution.association) as ActionsRun['association'] : null,
            issue: task?.issue ?? null, turn: task ? integer(attribution.turn) || null : null,
            startedAt, durationS: Number.isFinite(durationS) ? durationS : 0
		});
	}
	return [...latest.values()].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt) || b.id - a.id);
}
