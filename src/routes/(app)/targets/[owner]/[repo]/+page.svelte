<script lang="ts">
	import { ArrowLeftRight, GitBranch, GitPullRequest, Lock, PlayCircle } from 'lucide-svelte';
	import IssueIntents from '#lib/components/IssueIntents.svelte';
	import Alert from '#lib/components/Alert.svelte';
	import Avatar from '#lib/components/Avatar.svelte';
	import Badge from '#lib/components/Badge.svelte';
	import CodeBlock from '#lib/components/CodeBlock.svelte';
	import DataTable from '#lib/components/DataTable.svelte';
	import EmptyState from '#lib/components/EmptyState.svelte';
	import ErrorState from '#lib/components/ErrorState.svelte';
	import Inline from '#lib/components/Inline.svelte';
	import PageHeader from '#lib/components/PageHeader.svelte';
	import Panel from '#lib/components/Panel.svelte';
	import ReviewList from '#lib/components/ReviewList.svelte';
	import SavedData from '#lib/components/SavedData.svelte';
	import Skeleton from '#lib/components/Skeleton.svelte';
	import Tabs from '#lib/components/Tabs.svelte';
	import TaskSignals from '#lib/components/TaskSignals.svelte';
	import { duration, issueHref, relTime, reviewHref, taskHref } from '#lib/format.ts';
	import { withBase } from '#lib/paths.ts';
	import { PARKED_STAGES, inTarget, issueRepositories, taskStage, roleLabel, taskStageMeta, ciMeta, pullStateMeta, reviewStageMeta } from '#lib/meta.ts';
	import { api, profile, session } from '#lib/api/index.ts';
	import type { ActionsRun, ReviewSummary, Stage, Task, TargetView, Tone } from '#lib/types.ts';
	import type { PageProps } from './$types';

	let { data, params }: PageProps = $props();
	let tab = $state('issues');
	/** What the overview already loaded for this target, shown until its own read arrives. */
	const known = $derived.by(() => {
		const name = `${params.owner}/${params.repo}`;
		const target = session.targets.find((t) => [`${t.owner}/${t.repo}`, t.fork, ...issueRepositories(t)].includes(name));
		return target && { target, tasks: session.tasks.filter(inTarget(target)), issues: session.issues.filter(inTarget(target)), reviews: [] as ReviewSummary[] };
	});
	const view = $derived<TargetView | undefined>(data.resource.value ?? known);
	const configuration = $derived(view ? api.targetConfiguration(view.target.owner, view.target.repo) : undefined);
    $effect(() => configuration?.watch());
	const runsData = $derived(tab === 'runs' ? api.targetRuns(params.owner, params.repo) : undefined);
	// Displayed while loading and after a failure too, so no live change is missed.
	$effect(() => data.resource.watch());
	$effect(() => runsData?.watch());
	let group = $state('all');

	const groups: Record<string, { label: string; stages?: Stage[] }> = {
		all: { label: 'All stages' },
		active: { label: 'Active', stages: ['intake', 'plan', 'plan_qc', 'implement', 'publish', 'review'] },
		human: { label: 'Awaiting human', stages: ['clarify', 'planned', 'gates', 'ready'] },
		parked: { label: 'Blocked or stopped', stages: PARKED_STAGES },
		done: { label: 'Finished', stages: ['merged', 'observed_merged', 'closed', 'rejected'] }
	};
	const inGroup = (tasks: Task[]) => tasks.filter((t) => groups[group].stages?.includes(taskStage(t)) ?? true).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

    /** Link recorded standalone runs to their review instead of a contribution task. */
    const runTaskHref = (run: ActionsRun) => run.task ? run.kind === 'review'
        ? reviewHref({ ...run.task, pr: run.task.issue }) : taskHref(run.task) : '';
    const diagnosticHref = (run: ActionsRun) => run.task && run.diagnostic && run.kind !== 'review'
        ? `${issueHref(run.task)}?deployment=${encodeURIComponent(run.diagnostic.deployment)}&source=${encodeURIComponent(run.diagnostic.sourceId)}`
        : run.task && run.turn && run.kind !== 'review' ? `${taskHref(run.task)}/turns/${run.turn}` : '';

	const runTone: Record<ActionsRun['status'], Tone> = { success: 'success', failure: 'danger', in_progress: 'info', queued: 'neutral', cancelled: 'warning' };
</script>

<svelte:head><title>{params.owner}/{params.repo} · Concurro</title></svelte:head>

{#if !view && data.resource.error}
	<ErrorState error={data.resource.error} retry={data.resource.refresh} />
{:else if !view}
	<Skeleton rows={3} />
	<Panel title="Issues"><Skeleton rows={8} /></Panel>
{:else}
	{@const { tasks, issues, reviews } = view}
    {@const current = configuration?.value}
    {@const target = { ...view.target, ...current }}
	{@const prs = tasks.filter((t) => t.pr)}
	{@const retainedPulls = (view.indexedPulls ?? []).filter((pull) => !prs.some((task) => task.pr?.number === pull.number) && !reviews.some((review) => review.pr === pull.number))}
	{#if data.resource.error}<ErrorState error={data.resource.error} retry={data.resource.refresh} />{/if}
	<SavedData resource={data.resource} label="list" />
	<PageHeader title="{target.owner}/{target.repo}" subtitle={target.description}>
		<span class="pair">
			<span class="mono">{target.owner}/{target.repo}</span>
			<ArrowLeftRight size={14} aria-label="forked to" />
			<span class="mono">{target.fork}</span>
		</span>
		{#if current}
            <Badge tone={current.mode === 'autonomous' ? 'accent' : 'neutral'}>{current.mode}</Badge>
            <span class="branch"><GitBranch size={13} aria-hidden="true" /><span class="mono">{current.defaultBranch}</span></span>
        {:else}<Badge tone="neutral">Configuration {configuration?.error ? 'unavailable' : 'loading'}</Badge>{/if}
	</PageHeader>

    {#if configuration?.error}
        <Alert tone="warning" title="Current target configuration could not be loaded">Task lists remain available. Retry to read current model and policy settings.</Alert>
        <ErrorState error={configuration.error} retry={configuration.refresh} />
    {/if}
	<ul class="roster" aria-label="Model roster">
		{#each target.roster as r}
			<li><span class="role">{r.agent}</span><span class="mono">{r.profile}</span></li>
		{/each}
	</ul>

	<Tabs
		bind:value={tab}
		tabs={[
			{ value: 'issues', label: 'Issues', count: tasks.length + issues.length },
			{ value: 'pulls', label: 'Pull requests', count: prs.length + reviews.length + retainedPulls.length },
			{ value: 'runs', label: 'Actions runs' },
			{ value: 'config', label: 'Configuration' }
		]}
	>
		{#if tab === 'issues'}
			<IssueIntents {issues} />
			{@const rows = inGroup(tasks)}
			<Panel flush title="Enrolled issues" meta={String(rows.length)}>
				{#snippet actions()}
					<select aria-label="Filter by stage" bind:value={group}>
						{#each Object.entries(groups) as [value, g]}<option {value}>{g.label}</option>{/each}
					</select>
				{/snippet}
				{#if rows.length}
					<DataTable label="Issues">
						<thead><tr><th class="r">#</th><th>Issue</th><th>Stage</th><th>Prospective sponsors</th><th>Review</th><th class="r">Updated</th></tr></thead>
						<tbody>
							{#each rows as t (t.issue)}
								<tr>
									<td class="r mono muted">{t.issue}</td>
									<td class="title">
										<a href={taskHref(t)}><Inline text={t.title} /></a>
										<p class="sub">opened by {t.author} · {t.labels.join(' · ')}</p>
									</td>
									<td class="nowrap"><Badge meta={taskStageMeta(t)} />{#if t.historical}<Badge plain tone="neutral">Historical</Badge>{/if}</td>
									<td>{#each Object.entries(t.sponsorships?.slots ?? {}) as [provider, slot]}{#if slot?.sponsor_id}<p class="sub">{provider}: @{slot.login ?? slot.sponsor_id}</p>{/if}{/each}<span class="muted">{t.sponsorships?.status ?? 'pending'}</span></td>
									<td><TaskSignals task={t} /></td>
									<td class="r nowrap muted">{relTime(t.updatedAt)}</td>
								</tr>
							{/each}
						</tbody>
					</DataTable>
				{:else}
					<EmptyState title="No issues in this group" text="Label an issue with `concurro` on GitHub and run /concurro start to enroll it." />
				{/if}
			</Panel>
		{:else if tab === 'pulls'}
			<ReviewList {reviews} />
			{#if prs.length || !retainedPulls.length}
			<Panel flush title="Pull requests from Concurro" meta={String(prs.length)}>
				{#if prs.length}
					<DataTable label="Pull requests">
						<thead><tr><th class="r">#</th><th>Pull request</th><th>Head</th><th>Stage</th><th>Review</th><th class="r">Changes</th><th>State</th></tr></thead>
						<tbody>
							{#each prs as t (t.issue)}
								{@const pr = t.pr!}
								<tr>
									<td class="r mono muted">{pr.number}</td>
									<td class="title">
										<a href={taskHref(t)}>{pr.title}</a>
										<p class="sub"><span class="mono">{pr.branch}</span> · closes #{t.issue}</p>
									</td>
									<td class="mono nowrap">{pr.headSha}</td>
									<td><Badge meta={taskStageMeta(t)} />{#if t.historical}<Badge plain tone="neutral">Historical</Badge>{/if}</td>
									<td><TaskSignals task={t} /></td>
									<td class="r nowrap mono">{#if pr.additions !== null && pr.deletions !== null}<span class="add">+{pr.additions}</span> <span class="del">−{pr.deletions}</span>{:else}<span class="muted" title="Line counts are unavailable">—</span>{/if}</td>
									<td class="nowrap"><Badge plain meta={pullStateMeta({ open: pr.state ? pr.state === 'open' : !['merged', 'observed_merged', 'closed'].includes(t.stage), merged: pr.state === 'merged' || ['merged', 'observed_merged'].includes(t.stage), draft: !pr.ready })} /></td>
								</tr>
							{/each}
						</tbody>
					</DataTable>
				{:else if !retainedPulls.length}
					<EmptyState icon={GitPullRequest} title="No pull requests yet" text="Concurro opens a draft pull request from the fork when an implementation is published." />
				{/if}
			</Panel>
            {/if}
            {#if retainedPulls.length}
                <Panel flush title="Pull requests from Concurro" meta={String(retainedPulls.length)}>
                    <DataTable label="Pull requests from Concurro">
                        <thead><tr><th class="r">#</th><th>Pull request</th><th>Head</th><th>Stage</th><th>CI</th><th class="r">Changes</th><th>GitHub state</th><th class="r">Updated</th></tr></thead>
                        <tbody>
                            {#each retainedPulls as pull (pull.number)}
                                <tr>
                                    <td class="r mono muted">{pull.number}</td>
                                    <td class="title">
                                        <a href={`https://github.com/${target.owner}/${target.repo}/pull/${pull.number}`}><Inline text={pull.title} /></a>
                                        {#if pull.branch}<p class="sub mono">{pull.branch}{#if pull.baseBranch} → {pull.baseBranch}{/if}{#if pull.issue} · <a href={issueHref(pull.issue)}>issue #{pull.issue.issue}</a>{/if}</p>{/if}
                                    </td>
                                    <td class="mono nowrap">{#if pull.headSha}<span title={pull.headSha}>{pull.headSha.slice(0, 7)}</span>{:else}<span class="muted">—</span>{/if}</td>
                                    <td class="nowrap">{#if pull.workflowStage}<Badge meta={reviewStageMeta(pull.workflowStage)} />{:else}<span class="muted">—</span>{/if}</td>
                                    <td><Badge plain meta={ciMeta[pull.ci]} /></td>
                                    <td class="r nowrap mono">{#if pull.additions !== null && pull.deletions !== null}<span class="add">+{pull.additions}</span> <span class="del">−{pull.deletions}</span>{:else}<span class="muted">—</span>{/if}</td>
                                    <td class="nowrap">{#if ['open', 'closed', 'merged'].includes(pull.state)}<Badge plain meta={pullStateMeta({ open: pull.state === 'open', draft: pull.draft, merged: pull.state === 'merged' })} />{:else}<Badge plain tone="neutral">Unknown</Badge>{/if}</td>
                                    <td class="r nowrap muted">{relTime(pull.updatedAt)}</td>
                                </tr>
                            {/each}
                        </tbody>
                    </DataTable>
                </Panel>
            {/if}
		{:else if tab === 'runs' && !runsData?.value}
			{#if runsData?.error}
				<ErrorState error={runsData.error} retry={runsData.refresh} />
			{:else}
				<Panel title="Actions runs on the fork"><Skeleton rows={8} /></Panel>
			{/if}
		{:else if tab === 'runs' && runsData?.value}
			{@const { runs, message: runsMessage } = runsData.value}
			{#if runsData.error}<ErrorState error={runsData.error} retry={runsData.refresh} />{/if}
			<SavedData resource={runsData} label="runs" />
			<Panel flush title="Actions runs on the fork" meta={String(runs.length)}>
				{#if runsMessage && runs.length}
					<div class="notice"><Alert tone="warning" title="Some runs are missing">{runsMessage}</Alert></div>
				{/if}
				{#if runs.length}
					<DataTable label="Actions runs">
						<thead><tr><th>Run</th><th>Agent turn</th><th>Status</th><th>Task</th><th class="r">Started</th><th class="r">Duration</th></tr></thead>
						<tbody>
							{#each runs as run (run.id)}
								<tr>
									<td class="mono nowrap">
										<a href={`https://github.com/${target.fork}/actions/runs/${run.id}`}>{run.id}</a>{#if run.attempt && run.attempt > 1}<span class="muted"> ·{run.attempt}</span>{/if}
									</td>
									<td class="title">
										{#if diagnosticHref(run)}
                                            <a href={diagnosticHref(run)}>{run.title}</a>
										{:else}
											<span class="muted">{run.title}</span>
										{/if}
										{#if run.association === 'dispatched'}<span class="hint">dispatched only</span>{/if}
									</td>
									<td><Badge tone={runTone[run.status]}>{run.status}</Badge></td>
									<td class="mono nowrap">
										{#if run.task}<a href={runTaskHref(run)}>{run.task.repo}#{run.task.issue}</a>{:else}<span class="muted">—</span>{/if}
									</td>
									<td class="r nowrap muted">{relTime(run.startedAt)}</td>
									<td class="r nowrap">{duration(run.durationS * 1000)}</td>
								</tr>
							{/each}
						</tbody>
					</DataTable>
				{:else if runsMessage}
					<EmptyState icon={PlayCircle} title="Runs unavailable" text={runsMessage} />
				{:else}
					<EmptyState icon={PlayCircle} title="No runs yet" text="Each agent turn executes as a GitHub Actions run on the fork." />
				{/if}
			</Panel>
		{:else if !current}
            <Panel title="Current target configuration">{#if configuration?.error}<p class="muted">Current models and policy settings are unavailable.</p>{:else}<Skeleton rows={6} />{/if}</Panel>
		{:else}
			<div class="config">
				<Panel flush title="Model roster">
					{#if !target.roster.length}<EmptyState title="Model roster unavailable" text="Model configuration is not available in this view yet." />{:else}
					<DataTable label="Model roster">
						<thead><tr><th>Role</th><th>Agent</th><th>Profile</th><th>Provider</th><th>Model</th><th>Effort</th></tr></thead>
						<tbody>
							{#each target.roster as r}
								{@const p = current.profiles.find((p) => p.name === r.profile) ?? profile(r.profile)}
								<tr><td>{roleLabel[r.role]}</td><td class="mono">{r.agent}</td><td class="mono">{p.name}</td><td>{p.provider}</td><td class="mono">{p.model}</td><td>{p.effort}</td></tr>
							{/each}
						</tbody>
					</DataTable>
					{/if}
				</Panel>
				<Panel title="Target configuration">
					{#snippet actions()}<span class="ro"><Lock size={12} aria-hidden="true" /> Read-only · current settings</span>{/snippet}
                    {#if current.source}
                        <p class="sub">Current <span class="mono">{current.source.repository}</span> · <span class="mono">{current.source.branch}</span></p>
                        <p class="sub">Source commit <a class="mono" href={`https://github.com/${current.source.repository}/commit/${current.source.sha}`}>{current.source.sha}</a></p>
                        <p class="sub">These settings apply to new work. Existing tasks retain their pinned configuration.</p>
                    {/if}
					<CodeBlock text={target.config} />
				</Panel>
			</div>
		{/if}
	</Tabs>
{/if}

<style>
	:global(.more-trigger) {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 30px;
		height: 30px;
		border: 1px solid var(--border-strong);
		border-radius: var(--r-md);
		background: var(--surface);
		color: var(--text-2);
		cursor: pointer;
	}
	.notice {
		padding: var(--s-3) var(--s-4) 0;
	}
	.hint {
		margin-left: var(--s-2);
		padding: 0 6px;
		border: 1px solid var(--border);
		border-radius: var(--r-full);
		color: var(--text-3);
		font-size: var(--fs-2xs);
		line-height: 17px;
		white-space: nowrap;
	}
	.pair,
	.branch {
		display: inline-flex;
		align-items: center;
		gap: var(--s-2);
		color: var(--text-2);
		font-size: var(--fs-sm);
	}
	.roster {
		display: flex;
		flex-wrap: wrap;
		gap: var(--s-2);
		margin: 0;
		padding: 0;
		list-style: none;
	}
	.roster li {
		display: inline-flex;
		gap: var(--s-2);
		padding: 2px var(--s-2);
		border: 1px solid var(--border);
		border-radius: var(--r-md);
		background: var(--surface);
		font-size: var(--fs-xs);
	}
	.role {
		color: var(--text-3);
	}
	select {
		height: 26px;
		padding: 0 var(--s-2);
		border: 1px solid var(--border-strong);
		border-radius: var(--r-md);
		background: var(--surface);
		font-size: var(--fs-xs);
	}
	.add {
		color: var(--success-fg);
	}
	.del {
		color: var(--danger-fg);
	}
	.config {
		display: grid;
		gap: var(--s-4);
	}
	.ro {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		color: var(--text-3);
		font-size: var(--fs-xs);
	}
</style>
