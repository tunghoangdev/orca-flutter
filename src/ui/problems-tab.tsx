// Problems tab (VS Code-style diagnostics): structured `dart analyze --format=machine` results,
// severity & text filters, grouped-by-file or flat view, and 1-click jump to exact file:line:col in Orca editor.
import {
  Badge,
  Button,
  Callout,
  Card,
  EmptyState,
  Grid,
  Input,
  List,
  ListItem,
  RadioGroup,
  read,
  RelativeTime,
  Row,
  set,
  Spinner,
  Stack,
  Text,
  Tree,
  type IconName,
  type TreeItem
} from 'orca'
import type { Problem, ProblemSeverity } from '../types.ts'
import { actions, busy, problemFilter, problemQuery, problemSelected, problemView, snapshot } from './state.ts'

const severityIcon: Record<ProblemSeverity, IconName> = {
  error: 'error',
  warning: 'warning',
  info: 'info'
}

function filterProblems(items: Problem[], filter: 'all' | ProblemSeverity, query: string): Problem[] {
  const q = query.trim().toLowerCase()
  return items.filter(item => {
    if (filter !== 'all' && item.severity !== filter) return false
    if (!q) return true
    return (
      item.message.toLowerCase().includes(q) ||
      item.display.toLowerCase().includes(q) ||
      item.code.toLowerCase().includes(q)
    )
  })
}

function buildGroupedTree(items: Problem[]): { tree: TreeItem[]; byKey: Map<string, Problem>; fileKeys: string[] } {
  const byFile = new Map<string, Problem[]>()
  for (const item of items) {
    const list = byFile.get(item.display) ?? []
    list.push(item)
    byFile.set(item.display, list)
  }
  const byKey = new Map<string, Problem>()
  const fileKeys: string[] = []
  const tree: TreeItem[] = []
  for (const [display, list] of byFile.entries()) {
    const fileKey = `file:${display}`
    fileKeys.push(fileKey)
    const errs = list.filter(p => p.severity === 'error').length
    const warns = list.filter(p => p.severity === 'warning').length
    const summary = [
      errs ? `${errs} error${errs === 1 ? '' : 's'}` : null,
      warns ? `${warns} warning${warns === 1 ? '' : 's'}` : null,
      !errs && !warns ? `${list.length} info` : null
    ].filter(Boolean).join(', ')
    tree.push({
      key: fileKey,
      label: display,
      description: summary,
      icon: errs ? 'error' : warns ? 'warning' : 'file',
      children: list.map((p, idx) => {
        const key = `p:${display}:${p.line}:${p.column}:${idx}`
        byKey.set(key, p)
        return {
          key,
          label: p.message,
          description: `Ln ${p.line}, Col ${p.column} · ${p.code}`,
          icon: severityIcon[p.severity]
        }
      })
    })
  }
  return { tree, byKey, fileKeys }
}

export function ProblemsTab() {
  const state = read(snapshot)
  const problems = state.problems
  const disabled = !!read(busy) || !state.selection
  const analyzing = problems.status === 'analyzing'
  const filter = read(problemFilter)
  const query = read(problemQuery)
  const view = read(problemView)
  const filtered = filterProblems(problems.items, filter, query)
  const total = problems.counts.error + problems.counts.warning + problems.counts.info

  const { tree, byKey, fileKeys } = view === 'grouped' ? buildGroupedTree(filtered) : { tree: [], byKey: new Map<string, Problem>(), fileKeys: [] }
  const selectedItem = byKey.get(read(problemSelected))

  return (
    <Stack gap="md">
      <Grid columns={3} gap="sm">
        <Button size="sm" variant="solid" tone="accent" icon="search" disabled={disabled || analyzing} onPress={actions.analyze}>
          {analyzing ? 'Analyzing…' : 'Analyze'}
        </Button>
        <Button size="sm" variant="outline" icon="wrench" tooltip="dart fix --apply" disabled={disabled || analyzing} onPress={() => actions.task('fix')}>
          Dart Fix
        </Button>
        <Button size="sm" variant="outline" icon="edit" tooltip="dart format . · Ctrl/⌘+Alt+L" disabled={disabled || analyzing} onPress={() => actions.task('format')}>
          Format
        </Button>
      </Grid>

      <Row gap="sm" wrap align="center" justify="between">
        <Row gap="xs" wrap align="center">
          <Badge tone={problems.counts.error ? 'danger' : 'neutral'}>{`${problems.counts.error} error${problems.counts.error === 1 ? '' : 's'}`}</Badge>
          <Badge tone={problems.counts.warning ? 'warning' : 'neutral'}>{`${problems.counts.warning} warning${problems.counts.warning === 1 ? '' : 's'}`}</Badge>
          <Badge tone={problems.counts.info ? 'accent' : 'neutral'}>{`${problems.counts.info} info`}</Badge>
        </Row>
        {problems.updatedAt ? (
          <Text muted size="xs">
            Updated <RelativeTime at={problems.updatedAt} format="short" muted />
          </Text>
        ) : null}
      </Row>

      {analyzing ? <Spinner label="Running dart analyze…" /> : null}
      {problems.status === 'failed' ? (
        <Callout tone="danger" icon="error" title="Analyze failed">{problems.error}</Callout>
      ) : null}

      {problems.status === 'idle' && !analyzing ? (
        <EmptyState
          icon="search"
          title="No analysis run yet"
          description="Click Analyze (or save any .dart file) to inspect errors, warnings and lints. Click any problem to jump directly to its line."
        />
      ) : null}

      {problems.status === 'ready' && total === 0 ? (
        <Callout tone="success" icon="check" title="No problems found">
          All Dart files passed static analysis cleanly.
        </Callout>
      ) : null}

      {problems.items.length > 0 ? (
        <Stack gap="sm">
          <Input
            label="Filter problems"
            labelHidden
            type="search"
            value={query}
            placeholder="Filter by file, message or lint rule…"
            onChange={value => set(problemQuery, value)}
          />
          <Row gap="sm" justify="between" align="center" wrap>
            <RadioGroup
              label="Severity"
              labelHidden
              orientation="horizontal"
              value={filter}
              options={[
                { value: 'all', label: `All (${total})` },
                { value: 'error', label: `Errors (${problems.counts.error})` },
                { value: 'warning', label: `Warn (${problems.counts.warning})` },
                { value: 'info', label: `Info (${problems.counts.info})` }
              ]}
              onChange={value => set(problemFilter, value as 'all' | ProblemSeverity)}
            />
            <RadioGroup
              label="Layout"
              labelHidden
              orientation="horizontal"
              value={view}
              options={[
                { value: 'list', label: 'List' },
                { value: 'grouped', label: 'By file' }
              ]}
              onChange={value => set(problemView, value as 'list' | 'grouped')}
            />
          </Row>

          {filtered.length === 0 ? (
            <EmptyState icon="filter" title="No matching problems" description="Adjust your severity or search filter." />
          ) : view === 'list' ? (
            <Stack gap="xs">
              <Text muted size="xs">Click any problem to open the file at its exact line &amp; column.</Text>
              <List label="Problems">
                {filtered.slice(0, 120).map((p, idx) => (
                  <ListItem
                    key={`${p.file}:${p.line}:${p.column}:${idx}`}
                    icon={severityIcon[p.severity]}
                    title={p.message}
                    description={`${p.display}:${p.line}:${p.column} · ${p.code}`}
                    onPress={() => void actions.openFile(p.file, p.line, p.column)}
                  />
                ))}
              </List>
              {filtered.length > 120 ? (
                <Text muted size="xs">{`Showing first 120 of ${filtered.length} matching problems. Use the search box to narrow down.`}</Text>
              ) : null}
            </Stack>
          ) : (
            <Stack gap="sm">
              <Tree
                label="Problems by file"
                items={tree}
                defaultExpanded={fileKeys.slice(0, 12)}
                maxHeight="lg"
                selected={read(problemSelected)}
                onSelect={({ key }) => {
                  set(problemSelected, key)
                  const hit = byKey.get(key)
                  if (hit) void actions.openFile(hit.file, hit.line, hit.column)
                }}
                onAction={({ key }) => {
                  const hit = byKey.get(key)
                  if (hit) void actions.openFile(hit.file, hit.line, hit.column)
                }}
              />
              {selectedItem ? (
                <Card title={`${selectedItem.display}:${selectedItem.line}:${selectedItem.column}`} description={selectedItem.code}>
                  <Stack gap="sm">
                    <Text size="sm">{selectedItem.message}</Text>
                    <Row>
                      <Button size="sm" variant="outline" icon="file" onPress={() => actions.openFile(selectedItem.file, selectedItem.line, selectedItem.column)}>
                        Open at line {selectedItem.line}
                      </Button>
                    </Row>
                  </Stack>
                </Card>
              ) : null}
            </Stack>
          )}
        </Stack>
      ) : null}
    </Stack>
  )
}
