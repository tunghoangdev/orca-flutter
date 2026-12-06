// Run tab (streamlined): launch controls & run configurations.
// Live app output opens in its own split-down tab, and Reload/Restart/Stop live on the Status Bar & Output header.
import { Button, Callout, Card, Checkbox, CodeView, Collapsible, Grid, Input, RadioGroup, read, Row, Select, set, Stack, Text, Textarea } from 'orca'
import { display, runArgs } from '../args.ts'
import { buildModes, type Project, type RunOptions, type Session } from '../types.ts'
import { actions, busy, configName, options, snapshot, updateOptions } from './state.ts'

const active = (session?: Session) => !!session && ['starting', 'running', 'stopping'].includes(session.status)
const capitalize = (value: string) => value[0].toUpperCase() + value.slice(1)

function advancedSummary(run: RunOptions): string {
  const defines = run.dartDefines.split('\n').filter(line => line.trim() && !line.trim().startsWith('#')).length
  const parts = [
    run.target !== 'lib/main.dart' ? run.target : null,
    run.flavor ? `flavor ${run.flavor}` : null,
    defines ? `${defines} define${defines === 1 ? '' : 's'}` : null,
    run.defineFile || null,
    run.extraArgs ? 'extra args' : null
  ].filter(Boolean)
  return parts.length ? parts.join(' · ') : 'Entrypoint, flavor, dart-defines, extra flags'
}

function preview(): string {
  try { return display(runArgs(read(options))) } catch (cause) { return (cause as Error).message }
}

function ConfigurationPicker({ locked }: { locked: boolean }) {
  const state = read(snapshot)
  const names = Object.keys(state.configs).sort()
  if (!names.length) return null
  const name = read(configName)
  const load = (value: string) => {
    set(configName, value)
    set(options, { ...state.configs[value], deviceId: read(options).deviceId || state.configs[value].deviceId })
  }
  return (
    <Select
      label="Configuration"
      value={names.includes(name) ? name : ''}
      placeholder="Current settings (unsaved)"
      disabled={locked}
      options={names.map(value => ({ value, label: value }))}
      onChange={load}
    />
  )
}

function ManageConfigurations({ disabled, locked }: { disabled: boolean; locked: boolean }) {
  const names = Object.keys(read(snapshot).configs)
  const name = read(configName)
  return (
    <Collapsible title="Save configuration" description="Keep these settings under a name (e.g. Dev, Staging, Prod).">
      <Stack gap="sm">
        <Input label="Name" value={name} placeholder="e.g. Staging" maxLength={60} disabled={disabled} onChange={value => set(configName, value)} />
        <Grid minItemWidth="xs" gap="sm">
          <Button size="sm" variant="outline" icon="add" disabled={disabled || !name.trim()} onPress={() => actions.saveConfig(name)}>Save</Button>
          <Button size="sm" variant="outline" icon="check" tooltip="Used by Ctrl/⌘+Shift+F10 and Status Bar Run" disabled={locked} onPress={actions.saveOptions}>Set as default</Button>
          <Button size="sm" variant="outline" tone="danger" icon="delete" disabled={disabled || !names.includes(name)} onPress={() => { void actions.deleteConfig(name); set(configName, '') }}>Delete</Button>
        </Grid>
      </Stack>
    </Collapsible>
  )
}

export function RunTab({ project, session }: { project?: Project; session?: Session }) {
  const state = read(snapshot)
  const run = read(options)
  const disabled = !!read(busy) || !state.selection
  const isRunning = active(session)
  const locked = disabled || isRunning
  const targetDevice = state.devices.find(device => device.id === run.deviceId)
  const targetIsPhysicalIos =
    (!!targetDevice && targetDevice.platformType === 'ios' && !targetDevice.emulator) ||
    state.physicalIosDevices.some(p => p.udid === run.deviceId || p.identifier === run.deviceId)
  const canAttachEmulator = !!targetDevice && (targetDevice.platformType === 'android' || targetDevice.platformType === 'ios')
  const hasMobileVirtual =
    state.orcaEmulators.some(d => d.backend === 'android' || d.backend === 'ios') ||
    state.emulators.some(e => e.platform === 'ios' || e.platform.toLowerCase().includes('android')) ||
    state.physicalIosDevices.some(p => p.tunnelState.toLowerCase() === 'connected')

  if (project?.kind !== 'flutter') {
    return <Callout title="Dart package" icon="info">Use Problems, Tests, Tools and Packages for this package. Run, Build and DevTools need a Flutter project.</Callout>
  }

  return (
    <Stack gap="md">
      {!isRunning ? (
        <Row gap="xs" wrap>
          <Button size="md" variant="solid" tone="accent" icon="play" tooltip="Run · Ctrl/⌘+Shift+F10" disabled={locked || !run.deviceId} onPress={actions.run}>
            Run
          </Button>
          <Button size="md" variant="outline" icon="link" tooltip="flutter attach to an already-running app" disabled={locked || !run.deviceId} onPress={actions.attach}>
            Attach
          </Button>
          {canAttachEmulator || hasMobileVirtual ? (
            <Button
              size="md"
              variant="outline"
              icon="layers"
              tooltip={
                targetIsPhysicalIos
                  ? 'Open macOS iPhone Mirroring for this physical iPhone'
                  : canAttachEmulator
                    ? 'Attach & show target device in Orca Emulator (split right)'
                    : 'Boot headless iOS/Android simulator & attach in Orca'
              }
              disabled={disabled}
              onPress={() => actions.attachOrcaEmulator(canAttachEmulator ? run.deviceId : undefined)}
            >
              {targetIsPhysicalIos ? 'iPhone Mirroring' : 'Emulator'}
            </Button>
          ) : null}
        </Row>
      ) : (
        <Stack gap="xs">
          <Row gap="xs" wrap>
            <Button size="md" variant="solid" tone="accent" icon="terminal" tooltip="Focus split-down Flutter Output console" disabled={disabled} onPress={actions.openOutput}>
              Output
            </Button>
            <Button size="md" variant="outline" icon="refresh" tooltip="Stop and run again" disabled={disabled} onPress={actions.rerun}>
              Rerun
            </Button>
          </Row>
          <Text muted size="xs">{session!.message}</Text>
        </Stack>
      )}

      {!isRunning && session && session.status === 'failed' ? (
        <Callout tone="danger" icon="error" title="Last run failed">
          <Stack gap="xs">
            <Text size="sm">{session.message}</Text>
            <Row>
              <Button size="xs" variant="outline" icon="terminal" onPress={actions.openOutput}>View Output</Button>
            </Row>
          </Stack>
        </Callout>
      ) : null}

      <Card title="Run settings">
        <Stack gap="sm">
          <ConfigurationPicker locked={locked} />
          <Select
            label="Device"
            value={run.deviceId}
            placeholder={state.devices.length ? 'Select a device' : 'Detecting devices…'}
            disabled={locked}
            options={state.devices.map(device => ({ value: device.id, label: `${device.name} · ${device.platform}` }))}
            onChange={deviceId => actions.useDevice(deviceId)}
          />
          <RadioGroup
            label="Mode"
            orientation="horizontal"
            value={run.mode}
            disabled={locked}
            options={buildModes.map(value => ({ value, label: capitalize(value) }))}
            onChange={mode => updateOptions({ mode: mode as typeof run.mode })}
          />
          <Checkbox
            label="Open target device in Orca Emulator on Run"
            description="Opens full-height Mobile Emulator on the far right when starting the app."
            checked={state.autoAttachEmulatorOnRun}
            disabled={disabled}
            onChange={checked => void actions.setSetting('autoAttachEmulatorOnRun', checked)}
          />
          <Checkbox
            label="Auto-open DevTools (Network) once connected"
            description="Opens DevTools split right beside your main pane once the app VM service is ready."
            checked={state.autoOpenDevToolsOnRun}
            disabled={disabled}
            onChange={checked => void actions.setSetting('autoOpenDevToolsOnRun', checked)}
          />
          <Collapsible title="Advanced" description={advancedSummary(run)}>
            <Stack gap="sm">
              <Grid minItemWidth="sm" gap="sm">
                <Input label="Entrypoint" value={run.target} placeholder="lib/main.dart" disabled={locked} onChange={target => updateOptions({ target })} />
                <Input label="Flavor" value={run.flavor} placeholder="optional" disabled={locked} onChange={flavor => updateOptions({ flavor })} />
              </Grid>
              <Textarea label="Dart defines (KEY=VALUE per line)" rows={4} value={run.dartDefines} placeholder={'API_URL=https://staging.example.com\nFEATURE_X=true'} disabled={locked} onChange={dartDefines => updateOptions({ dartDefines })} />
              <Input label="Define file" value={run.defineFile} placeholder="config/dev.json" disabled={locked} onChange={defineFile => updateOptions({ defineFile })} />
              <Input label="Extra arguments" value={run.extraArgs} placeholder="--web-port 8080 --no-pub" disabled={locked} onChange={extraArgs => updateOptions({ extraArgs })} />
              <CodeView label="Command" code={preview()} wrap />
            </Stack>
          </Collapsible>
          <ManageConfigurations disabled={disabled} locked={locked} />
        </Stack>
      </Card>

      {state.sessions.filter(other => other.projectPath !== state.selection?.projectPath && active(other)).map(other => (
        <Text key={other.key} muted size="xs">{`${other.projectName} is also running on ${other.deviceId}.`}</Text>
      ))}
    </Stack>
  )
}
