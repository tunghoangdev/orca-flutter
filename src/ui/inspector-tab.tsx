// Inspector & DevTools tab:
// - Opens Flutter DevTools & package DevTools Extensions INSIDE Orca (reusing 1 tab, never launching an external browser).
// - Live widget summary tree with jump-to-source (exact line & column).
// - Full VS Code-style debug toggles (inspector, debug paint, repaint rainbow, perf overlay, baselines, slow animations, banner).
import {
  Button,
  Callout,
  Card,
  CodeView,
  Collapsible,
  EmptyState,
  Grid,
  KeyValue,
  Link,
  List,
  ListItem,
  read,
  Row,
  Select,
  set,
  Stack,
  Switch,
  Text,
  Tree,
  type IconName,
  type TreeItem
} from 'orca'
import {
  brightnessOverrides,
  devToolsPages,
  dumpKinds,
  platformOverrides,
  type DebugToggle,
  type DumpKind,
  type Session,
  type WidgetNode
} from '../types.ts'
import { actions, busy, dumpKind, dumpText, snapshot, tab, widgetRoot, widgetSelected } from './state.ts'

const toggles: [DebugToggle, string][] = [
  ['inspector', 'Select widget on device'],
  ['paint', 'Debug paint'],
  ['repaintRainbow', 'Repaint rainbow'],
  ['performance', 'Performance overlay'],
  ['baselines', 'Paint baselines'],
  ['slowAnimations', 'Slow animations'],
  ['banner', 'Debug banner']
]

const pageIcons: Record<string, IconName> = {
  inspector: 'search',
  performance: 'activity',
  'cpu-profiler': 'gauge',
  memory: 'database',
  network: 'globe',
  logging: 'file-text',
  debugger: 'bug',
  'app-size': 'package',
  'deep-links': 'link',
  dtd: 'settings'
}

function toItems(node: WidgetNode): TreeItem {
  return {
    key: node.id,
    label: node.label,
    description: node.file ? `${node.file}${node.line ? `:${node.line}` : ''}` : undefined,
    children: node.children.map(toItems)
  }
}

function find(node: WidgetNode | null, id: string): WidgetNode | null {
  if (!node) return null
  if (node.id === id) return node
  for (const child of node.children) {
    const hit = find(child, id)
    if (hit) return hit
  }
  return null
}

const dumpLabels: Record<DumpKind, string> = {
  widgets: 'Widget tree (full)',
  render: 'Render tree',
  layers: 'Layer tree',
  semantics: 'Semantics tree'
}

function DevToolsCard({ session, disabled }: { session?: Session; disabled: boolean }) {
  const state = read(snapshot)
  const running = session?.status === 'running' && session.inspectable
  return (
    <Card
      title="Flutter DevTools (in Orca)"
      description="Opens inside Orca and reuses a single DevTools tab when switching pages."
    >
      <Stack gap="sm">
        <Grid columns={2} gap="xs">
          {[0, 1].map(col => (
            <List key={col} label={col === 0 ? 'DevTools pages' : 'More DevTools pages'}>
              {devToolsPages
                .filter((_, idx) => idx % 2 === col)
                .map(page => (
                  <ListItem
                    key={page.id}
                    icon={pageIcons[page.id] ?? 'layers'}
                    title={page.title}
                    disabled={disabled || (page.needsSession && !running)}
                    onPress={() => void actions.openDevTools(page.id)}
                  />
                ))}
            </List>
          ))}
        </Grid>

        {state.devToolsExtensions.length > 0 ? (
          <Stack gap="xs">
            <Text size="xs" weight="semibold" muted>DevTools Extensions</Text>
            <List label="DevTools extensions">
              {state.devToolsExtensions.map(name => (
                <ListItem
                  key={name}
                  icon="puzzle"
                  title={name}
                  disabled={disabled || !running}
                  onPress={() => void actions.openDevTools(`${name}_ext`)}
                />
              ))}
            </List>
          </Stack>
        ) : null}

        <Row gap="xs" wrap>
          <Button size="sm" variant="outline" icon="layers" disabled={disabled} onPress={actions.widgetPreview}>
            Widget Preview
          </Button>
          <Button size="sm" variant="outline" icon="copy" disabled={disabled || !running} onPress={() => actions.copyUri('vm')}>
            Copy VM URI
          </Button>
          <Button size="sm" variant="outline" icon="copy" disabled={disabled} onPress={() => actions.copyUri('dtd')}>
            Copy DTD URI
          </Button>
        </Row>

        {session?.devToolsUrl && running ? (
          <Row gap="sm" align="center">
            <Text muted size="xs">Prefer external browser?</Text>
            <Link href={session.devToolsUrl}>Open externally</Link>
          </Row>
        ) : null}
      </Stack>
    </Card>
  )
}

export function InspectorTab({ session }: { session?: Session }) {
  const root = read(widgetRoot)
  const selected = find(root, read(widgetSelected))
  const disabled = !!read(busy)
  const running = session?.status === 'running'

  return (
    <Stack gap="md">
      <DevToolsCard session={session} disabled={disabled} />

      {!running ? (
        <Stack gap="sm">
          <EmptyState
            icon="layers"
            title="Run the app to inspect widgets"
            description="Start or attach to the app in debug or profile mode for live widget tree & debug toggles."
          />
          <Row justify="center">
            <Button size="sm" variant="outline" icon="play" onPress={() => set(tab, 'run')}>Go to Run</Button>
          </Row>
        </Stack>
      ) : !session.inspectable ? (
        <Callout title="Inspector unavailable" icon="info">
          Release builds have no VM service. Run in debug or profile mode.
        </Callout>
      ) : (
        <Stack gap="md">
          <Card title="Widget tree" description="Widgets created by your project. Enter or Open source jumps directly to the line.">
            <Stack gap="sm">
              <Grid columns={2} gap="sm">
                <Button size="sm" variant="solid" tone="accent" icon="refresh" disabled={disabled} onPress={actions.widgetTree}>
                  {root ? 'Refresh tree' : 'Load tree'}
                </Button>
                <Button size="sm" variant="outline" icon="download" tooltip="Phones, emulators and simulators; saved to build/screenshots/" disabled={disabled} onPress={actions.screenshot}>
                  Screenshot
                </Button>
              </Grid>
              {root ? (
                <Tree
                  label="Widget tree"
                  items={[toItems(root)]}
                  defaultExpanded={[root.id]}
                  maxHeight="lg"
                  selected={read(widgetSelected)}
                  onSelect={({ key }) => set(widgetSelected, key)}
                  onAction={({ key }) => {
                    const node = find(root, key)
                    if (node?.file) void actions.openFile(node.file, node.line, node.column)
                  }}
                />
              ) : null}
              {selected ? (
                <Stack gap="sm">
                  <KeyValue
                    items={[
                      { label: 'Widget', value: selected.label },
                      { label: 'Source', value: selected.file ? `${selected.file}${selected.line ? `:${selected.line}` : ''}` : 'Framework / package' },
                      { label: 'Children', value: String(selected.children.length) }
                    ]}
                  />
                  {selected.file ? (
                    <Row>
                      <Button size="sm" variant="outline" icon="file" disabled={disabled} onPress={() => actions.openFile(selected.file!, selected.line, selected.column)}>
                        Open source
                      </Button>
                    </Row>
                  ) : null}
                </Stack>
              ) : null}
            </Stack>
          </Card>

          <Card title="Debug view" description="Toggle visual debugging overlays on the running app.">
            <Stack gap="sm">
              <Grid minItemWidth="sm" gap="sm">
                <Select
                  label="Platform"
                  value={session.platform}
                  disabled={disabled}
                  options={platformOverrides.map(value => ({ value, label: value === 'default' ? 'Device default' : value }))}
                  onChange={value => actions.override('platform', value)}
                />
                <Select
                  label="Brightness"
                  value={session.brightness}
                  disabled={disabled}
                  options={brightnessOverrides.map(value => ({ value, label: value === 'default' ? 'Device default' : value[0].toUpperCase() + value.slice(1) }))}
                  onChange={value => actions.override('brightness', value)}
                />
              </Grid>
              <Stack gap="xs">
                {toggles.map(([toggle, label]) => (
                  <Switch key={toggle} label={label} checked={session.toggles[toggle]} disabled={disabled} onChange={enabled => actions.toggle(toggle, enabled)} />
                ))}
              </Stack>
            </Stack>
          </Card>

          <Collapsible title="Text dumps" description="Widget, render, layer and semantics trees as Flutter prints them.">
            <Stack gap="sm">
              <Grid minItemWidth="sm" gap="sm">
                <Select
                  label="Tree"
                  value={read(dumpKind)}
                  options={dumpKinds.map(value => ({ value, label: dumpLabels[value] }))}
                  onChange={value => set(dumpKind, value as DumpKind)}
                />
                <Button size="sm" variant="outline" icon="file-text" disabled={disabled} onPress={() => actions.dump(read(dumpKind))}>Dump</Button>
              </Grid>
              {read(dumpText) ? <CodeView label={dumpLabels[read(dumpKind)]} code={read(dumpText)} maxHeight="lg" /> : null}
            </Stack>
          </Collapsible>
        </Stack>
      )}
    </Stack>
  )
}
