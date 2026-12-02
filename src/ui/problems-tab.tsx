// Problems tab (VS Code-style diagnostics): structured `dart analyze --format=machine` results,
// color-coded Errors / Warnings / Info cards, responsive severity filter pills, search,
// grouped-by-file or colored list view, and 1-click jump to exact file:line:col in Orca editor.
import {
  Badge,
  Box,
  Button,
  Callout,
  Code,
  EmptyState,
  Grid,
  IconButton,
  Input,
  read,
  RelativeTime,
  Row,
  set,
  Spinner,
  Stack,
  Text,
  Tree,
  type IconName,
  type Tone,
  type TreeItem
} from 'orca'
import type { Problem, ProblemSeverity } from '../types.ts'
import { actions, busy, problemFilter, problemQuery, problemSelected, problemView, snapshot } from './state.ts'

const severityIcon: Record<ProblemSeverity, IconName> = {
  error: 'error',
  warning: 'warning',
  info: 'info'
}

const severityTone: Record<ProblemSeverity, Tone> = {
  error: 'danger',
  warning: 'warning',
  info: 'accent'
}

const severityTag: Record<ProblemSeverity, string> = {
  error: 'ERROR',
  warning: 'WARN',
  info: 'INFO'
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

function ProblemCard({ item }: { item: Problem }) {
  const tone = severityTone[item.severity]
  const bg = item.severity === 'info' ? 'card' : tone
  return (
    <Box border={tone} background={bg} padding="sm" radius="md" gap="xs">
      <Row justify="between" align="center" gap="xs">
        <Row gap="xs" align="center" wrap>
          <Badge tone={tone}>{severityTag[item.severity]}</Badge>
          <Code>{item.code}</Code>
        </Row>
        <Button
          size="xs"
          variant="outline"
          tone={tone}
          icon="file"
          tooltip={`Open ${item.display} at line ${item.line}, column ${item.column}`}
          onPress={() => void actions.openFile(item.file, item.line, item.column)}
        >
          {`Ln ${item.line}:${item.column}`}
        </Button>
      </Row>
      <Text size="sm" weight="medium" tone={tone}>{item.message}</Text>
      <Row justify="between" align="center" gap="xs">
        <Text size="xs" muted truncate>{item.display}</Text>
        <IconButton
          size="xs"
          variant="ghost"
          tone={tone}
          icon="next"
          label={`Go to ${item.display}:${item.line}`}
          onPress={() => void actions.openFile(item.file, item.line, item.column)}
        />
      </Row>
    </Box>
  )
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
          <Box direction="row" gap="xs" wrap justify="between" align="center">
            <Box direction="row" gap="xs" wrap>
              <Button
                size="xs"
                variant={filter === 'all' ? 'solid' : 'outline'}
                tone={filter === 'all' ? 'accent' : 'neutral'}
                onPress={() => set(problemFilter, 'all')}
              >
                {`All (${total})`}
              </Button>
              <Button
                size="xs"
                icon="error"
                variant={filter === 'error' ? 'solid' : 'outline'}
                tone={problems.counts.error > 0 || filter === 'error' ? 'danger' : 'neutral'}
                onPress={() => set(problemFilter, 'error')}
              >
                {`Errors (${problems.counts.error})`}
              </Button>
              <Button
                size="xs"
                icon="warning"
                variant={filter === 'warning' ? 'solid' : 'outline'}
                tone={problems.counts.warning > 0 || filter === 'warning' ? 'warning' : 'neutral'}
                onPress={() => set(problemFilter, 'warning')}
              >
                {`Warn (${problems.counts.warning})`}
              </Button>
              <Button
                size="xs"
                icon="info"
                variant={filter === 'info' ? 'solid' : 'outline'}
                tone={problems.counts.info > 0 || filter === 'info' ? 'accent' : 'neutral'}
                onPress={() => set(problemFilter, 'info')}
              >
                {`Info (${problems.counts.info})`}
              </Button>
            </Box>
            <Box direction="row" gap="xs">
              <Button
                size="xs"
                variant={view === 'list' ? 'solid' : 'outline'}
                tone={view === 'list' ? 'accent' : 'neutral'}
                onPress={() => set(problemView, 'list')}
              >
                Cards
              </Button>
              <Button
                size="xs"
                variant={view === 'grouped' ? 'solid' : 'outline'}
                tone={view === 'grouped' ? 'accent' : 'neutral'}
                onPress={() => set(problemView, 'grouped')}
              >
                By file
              </Button>
            </Box>
          </Box>

          {filtered.length === 0 ? (
            <EmptyState icon="filter" title="No matching problems" description="Adjust your severity or search filter." />
          ) : view === 'list' ? (
            <Stack gap="xs">
              {filtered.slice(0, 80).map((p, idx) => (
                <ProblemCard key={`${p.file}:${p.line}:${p.column}:${idx}`} item={p} />
              ))}
              {filtered.length > 80 ? (
                <Text muted size="xs">{`Showing first 80 of ${filtered.length} matching problems. Use the search box to narrow down.`}</Text>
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
              {selectedItem ? <ProblemCard item={selectedItem} /> : null}
            </Stack>
          )}
        </Stack>
      ) : null}
    </Stack>
  )
}
