// Panel entry: header with live status & Problems badges, workspace/package pickers, and responsive wrapping tabs.
import { Badge, Box, Button, Callout, EmptyState, Heading, IconButton, on, plugin, read, Row, Select, Separator, set, Spinner, Stack, Text, type IconName, type PanelContext } from 'orca'
import { hasUpdate } from './pub.ts'
import './protocol.ts'
import { isLocal, type Workspace } from './types.ts'
import { actions, busy, error, load, loading, setSignal, snapshot, tab, toast, workspaceId } from './ui/state.ts'
import { RunTab } from './ui/run-tab.tsx'
import { ProblemsTab } from './ui/problems-tab.tsx'
import { InspectorTab } from './ui/inspector-tab.tsx'
import { TestsTab } from './ui/tests-tab.tsx'
import { ChecksTab } from './ui/checks-tab.tsx'
import { PackagesTab } from './ui/packages-tab.tsx'
import { BuildTab } from './ui/build-tab.tsx'
import { DevicesTab } from './ui/devices-tab.tsx'
import { CreateProject } from './ui/create-project.tsx'

export function setup(ctx: PanelContext): void {
  setSignal(ctx.signal)
  ctx.subscriptions.push(
    plugin.on('tools.changed', ({ workspaceId }) => {
      const current = read(snapshot).selection
      if (current && current.workspaceId === workspaceId) void load(current)
    })
  )
  ctx.subscriptions.push(
    plugin.on('tools.openTab', ({ tab: nextTab }) => {
      openTab(nextTab)
    })
  )
  ctx.subscriptions.push(on('workspace.changed', () => { void load({}, true) }))
  void load()
}

const workspaceLabel = (workspace: Workspace) =>
  [workspace.project && workspace.project !== workspace.name ? workspace.project : null, workspace.name, workspace.branch].filter(Boolean).join(' · ')

function pickerOrder(workspaces: Workspace[]): Workspace[] {
  return [...workspaces].sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0) || workspaceLabel(a).localeCompare(workspaceLabel(b)))
}

function openTab(value: string): void {
  set(tab, value)
  const state = read(snapshot)
  if (!state.selection) return
  if (value === 'packages' && state.packages === null && state.packagesStatus === 'idle') void actions.checkPackages()
  if (value === 'problems' && state.problems.status === 'idle') void actions.analyze()
  if (value === 'devices' && state.orcaEmulators.length === 0 && state.orcaAttachedEmulators.length === 0) void actions.refreshOrcaEmulators()
}

export default function Panel() {
  const state = read(snapshot)
  const selected = state.selection
  const project = state.projects.find(project => project.relativePath === selected?.projectPath)
  const session = state.sessions.find(session => session.projectPath === selected?.projectPath)
  const running = session && ['starting', 'running', 'stopping'].includes(session.status)
  const updates = (state.packages ?? []).filter(hasUpdate).length
  const errCount = state.problems.counts.error
  const warnCount = state.problems.counts.warning
  const problemsLabel = errCount || warnCount ? `Problems (${errCount + warnCount})` : 'Problems'
  const activeTab = read(tab)
  const navTabs: { value: string; label: string; icon: IconName; alert?: boolean }[] = [
    { value: 'run', label: 'Run', icon: 'play' },
    { value: 'problems', label: problemsLabel, icon: 'warning', alert: errCount > 0 },
    { value: 'inspector', label: 'DevTools', icon: 'layers' },
    { value: 'tests', label: 'Tests', icon: 'check' },
    { value: 'checks', label: 'Tools', icon: 'wrench' },
    { value: 'packages', label: 'Packages', icon: 'package' },
    { value: 'build', label: 'Build', icon: 'hammer' },
    { value: 'devices', label: 'Devices', icon: 'blocks' }
  ]

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Flutter &amp; Dart</Heading>
        <Row gap="sm" align="center">
          <Badge tone={read(busy) ? 'accent' : running ? 'success' : 'neutral'}>
            {read(busy) ? `${read(busy)}…` : running ? `${session.status} · ${session.mode}` : 'Idle'}
          </Badge>
          <IconButton size="sm" variant="ghost" icon="refresh" label="Refresh projects and devices" disabled={!!read(busy) || !selected} onPress={actions.refresh} />
        </Row>
      </Row>
      <Text muted size="xs">{state.sdkVersion || 'Refresh to detect your Flutter SDK.'}</Text>

      {read(error) ? (
        <Callout tone="danger" icon="error" title="Action failed">
          <Stack gap="xs">
            <Text size="sm">{read(error)}</Text>
            <Row><Button size="sm" variant="outline" icon="close" onPress={actions.dismissError}>Dismiss</Button></Row>
          </Stack>
        </Callout>
      ) : null}

      {read(toast) ? (
        <Callout tone="success" icon="check">
          <Row justify="between" align="center" gap="sm">
            <Text size="sm">{read(toast)}</Text>
            <IconButton size="xs" variant="ghost" icon="close" label="Dismiss notice" onPress={actions.dismissToast} />
          </Row>
        </Callout>
      ) : null}

      {read(loading) ? <Spinner label="Finding Dart and Flutter projects" /> : null}

      <Select
        label="Workspace"
        value={read(workspaceId)}
        placeholder="Choose workspace"
        disabled={!!read(busy)}
        options={pickerOrder(state.workspaces.filter(isLocal)).map(workspace => ({ value: workspace.id, label: workspaceLabel(workspace) }))}
        onChange={id => { set(workspaceId, id); void load({ workspaceId: id }) }}
      />

      {state.projects.length ? (
        <Select
          label="Package"
          value={selected?.projectPath ?? ''}
          disabled={!!read(busy)}
          options={state.projects.map(project => ({ value: project.relativePath, label: `${project.name} · ${project.relativePath}` }))}
          onChange={projectPath => void load({ workspaceId: read(workspaceId), projectPath })}
        />
      ) : null}

      {!selected && !read(loading) ? <EmptyState icon="folder" title="Open a Dart or Flutter project" description={state.notice} /> : null}
      {!selected && state.creatable ? <CreateProject workspaceId={state.creatable.workspaceId} /> : null}

      {selected ? (
        <Stack gap="md">
          <Row gap="xs" wrap>
            <Badge tone="accent">{project?.kind === 'flutter' ? (project.app ? 'Flutter app' : 'Flutter package') : 'Dart package'}</Badge>
            {state.devices.length ? <Badge>{`${state.devices.length} device${state.devices.length === 1 ? '' : 's'}`}</Badge> : null}
            {errCount ? <Badge tone="danger">{`${errCount} error${errCount === 1 ? '' : 's'}`}</Badge> : null}
            {warnCount ? <Badge tone="warning">{`${warnCount} warn`}</Badge> : null}
            {updates ? <Badge tone="warning">{`${updates} update${updates === 1 ? '' : 's'}`}</Badge> : null}
          </Row>
          {state.notice ? <Callout tone="neutral">{state.notice}</Callout> : null}
          <Box direction="row" gap="xs" wrap>
            {navTabs.map(item => {
              const isCurrent = activeTab === item.value
              return (
                <Button
                  key={item.value}
                  size="xs"
                  icon={item.icon}
                  variant={isCurrent ? 'solid' : 'outline'}
                  tone={isCurrent ? 'accent' : item.alert ? 'danger' : 'neutral'}
                  onPress={() => openTab(item.value)}
                >
                  {item.label}
                </Button>
              )
            })}
          </Box>
          <Separator />
          {activeTab === 'run' ? <RunTab project={project} session={session} />
            : activeTab === 'problems' ? <ProblemsTab />
            : activeTab === 'inspector' ? <InspectorTab session={session} />
            : activeTab === 'tests' ? <TestsTab />
            : activeTab === 'checks' ? <ChecksTab project={project} />
            : activeTab === 'packages' ? <PackagesTab />
            : activeTab === 'build' ? <BuildTab project={project} />
            : activeTab === 'devices' ? <DevicesTab />
            : <RunTab project={project} session={session} />}
        </Stack>
      ) : null}
    </Stack>
  )
}
