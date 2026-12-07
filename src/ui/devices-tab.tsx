// Devices tab: connected devices, Orca Emulator in-app screen attach/detach, enable missing platforms,
// Flutter emulators/simulators, GPS location, and creating Android AVDs.
import { Badge, Button, Card, Checkbox, Collapsible, Grid, Input, Link, List, ListItem, read, Row, Select, set, Stack, Text } from 'orca'
import type { OrcaEmulatorDevice } from '../types.ts'
import { actions, busy, emulatorId, emulatorName, imageId, latitude, locationDevice, longitude, options, orcaEmulatorId, snapshot } from './state.ts'

const places: [string, string, string][] = [
  ['Ho Chi Minh City', '10.7769', '106.7009'],
  ['Hanoi', '21.0285', '105.8542'],
  ['Tokyo', '35.6762', '139.6503'],
  ['San Francisco', '37.7749', '-122.4194'],
  ['New York', '40.7128', '-74.0060'],
  ['London', '51.5072', '-0.1276'],
  ['Zurich', '47.3769', '8.5417'],
  ['Sydney', '-33.8688', '151.2093']
]

function orcaDeviceLabel(dev: OrcaEmulatorDevice): string {
  const meta = dev.osVersion
    ? `Android ${dev.osVersion}${dev.apiLevel ? ` (API ${dev.apiLevel})` : ''}`
    : dev.detail || dev.backend.toUpperCase()
  return `${dev.name} · ${meta} · ${dev.state}`
}

function OrcaEmulatorCard({ idle }: { idle: boolean }) {
  const state = read(snapshot)
  const target = read(options).deviceId
  const attachedSet = new Set(state.orcaAttachedEmulators.map(s => s.deviceUdid))
  const selectedId = read(orcaEmulatorId)
  const selectedDev = state.orcaEmulators.find(d => d.id === selectedId)

  return (
    <Card
      title="Orca Emulator (in-app screen)"
      description="Attach any iOS Simulator, Android AVD or Android device directly into Orca's built-in Emulator tab."
    >
      <Stack gap="sm">
        {state.orcaAttachedEmulators.length > 0 ? (
          <Stack gap="xs">
            <Text size="xs" weight="semibold" muted>Attached in this workspace</Text>
            {state.orcaAttachedEmulators.map(sess => {
              const matched = state.orcaEmulators.find(d => d.id === sess.deviceUdid)
              const label = matched ? `${matched.name} (${sess.backend})` : `${sess.deviceUdid} (${sess.backend})`
              return (
                <Row key={sess.deviceUdid} gap="xs" justify="between" align="center" wrap>
                  <Row gap="xs" align="center">
                    <Badge tone="success">attached</Badge>
                    <Text size="sm" weight="medium">{label}</Text>
                  </Row>
                  <Row gap="xs">
                    <Button size="xs" variant="outline" icon="layers" disabled={!idle} onPress={() => actions.attachOrcaEmulator(sess.deviceUdid)}>
                      Focus
                    </Button>
                    <Button size="xs" variant="outline" icon="close" disabled={!idle} onPress={() => actions.detachOrcaEmulator(sess.deviceUdid, false)}>
                      Detach
                    </Button>
                    <Button size="xs" variant="outline" tone="danger" icon="stop" disabled={!idle} onPress={() => actions.detachOrcaEmulator(sess.deviceUdid, true)}>
                      Shutdown
                    </Button>
                  </Row>
                </Row>
              )
            })}
          </Stack>
        ) : null}

        {state.orcaEmulators.length > 0 ? (
          <Stack gap="sm">
            <Select
              label="Simulator / Device"
              value={selectedId}
              placeholder="Choose a device to attach"
              disabled={!idle}
              options={state.orcaEmulators.map(dev => ({
                value: dev.id,
                label: `${attachedSet.has(dev.id) ? '● ' : ''}${orcaDeviceLabel(dev)}`
              }))}
              onChange={value => {
                set(orcaEmulatorId, value)
                if (state.devices.some(d => d.id === value)) actions.useDevice(value)
              }}
            />
            <Row gap="sm" wrap>
              <Button
                size="sm"
                variant="solid"
                tone="accent"
                icon="layers"
                disabled={!idle || !selectedId}
                onPress={() => actions.attachOrcaEmulator(selectedId)}
              >
                {selectedId && attachedSet.has(selectedId) ? 'Focus in Orca Emulator' : 'Attach to Orca Emulator'}
              </Button>
              {selectedDev && selectedDev.state === 'booted' && target !== selectedDev.id ? (
                <Button size="sm" variant="outline" icon="check" disabled={!idle} onPress={() => actions.useDevice(selectedDev.id)}>
                  Set as Run target
                </Button>
              ) : null}
              <Button size="sm" variant="outline" icon="refresh" disabled={!idle} onPress={actions.refreshOrcaEmulators}>
                Reload list
              </Button>
            </Row>
          </Stack>
        ) : (
          <Row gap="sm" justify="between" align="center">
            <Text muted size="xs">Load iOS Simulators, Android AVDs &amp; connected devices via `orca emulator`.</Text>
            <Button size="sm" variant="outline" icon="refresh" disabled={!idle} onPress={actions.refreshOrcaEmulators}>
              Scan Orca Emulators
            </Button>
          </Row>
        )}

        <Checkbox
          label="Headless scrcpy before Android attach"
          description="Automatically runs scrcpy --no-window --no-video --no-audio (plus Settings flags, default --keep-active -S) before attaching to Orca Emulator."
          checked={state.headlessScrcpyOnAttach}
          disabled={!idle}
          onChange={checked => void actions.setSetting('headlessScrcpyOnAttach', checked)}
        />
      </Stack>
    </Card>
  )
}

function Location() {
  const state = read(snapshot)
  const emulators = state.devices.filter(device => device.emulator && (device.platform.startsWith('android') || device.platform === 'ios'))
  if (!emulators.length) return null
  const device = emulators.some(item => item.id === read(locationDevice)) ? read(locationDevice) : emulators[0].id
  const valid =
    Math.abs(Number(read(latitude))) <= 90 &&
    Math.abs(Number(read(longitude))) <= 180 &&
    read(latitude).trim() !== '' &&
    read(longitude).trim() !== ''
  return (
    <Card title="Location" description="Move an emulator's GPS for testing maps and location features.">
      <Stack gap="sm">
        {emulators.length > 1 ? (
          <Select label="Emulator" value={device} options={emulators.map(item => ({ value: item.id, label: item.name }))} onChange={value => set(locationDevice, value)} />
        ) : null}
        <Select
          label="Place"
          value=""
          placeholder="Pick a city, or type coordinates below"
          options={places.map(([name]) => ({ value: name, label: name }))}
          onChange={value => {
            const place = places.find(([name]) => name === value)!
            set(latitude, place[1])
            set(longitude, place[2])
          }}
        />
        <Grid columns={2} gap="sm">
          <Input label="Latitude" value={read(latitude)} placeholder="10.7769" maxLength={12} invalid={!valid} onChange={value => set(latitude, value.trim())} />
          <Input label="Longitude" value={read(longitude)} placeholder="106.7009" maxLength={12} invalid={!valid} onChange={value => set(longitude, value.trim())} />
        </Grid>
        <Button size="sm" variant="outline" icon="globe" disabled={!!read(busy) || !valid} onPress={() => { set(locationDevice, device); void actions.setLocation() }}>
          Set location
        </Button>
      </Stack>
    </Card>
  )
}

export function DevicesTab() {
  const state = read(snapshot)
  const idle = !read(busy) && !!state.selection
  const disabled = !idle || state.jobs.some(job => job.status === 'running')
  const target = read(options).deviceId
  const targetDevice = state.devices.find(device => device.id === target)
  const targetIsPhysicalIos =
    (!!targetDevice && targetDevice.platformType === 'ios' && !targetDevice.emulator) ||
    state.physicalIosDevices.some(p => p.udid === target || p.identifier === target)
  const targetCanAttach = !!targetDevice && (targetDevice.platformType === 'android' || targetDevice.platformType === 'ios')
  const attachedSet = new Set(state.orcaAttachedEmulators.map(s => s.deviceUdid))
  const runningDeviceIds = new Set(state.devices.map(d => d.id))
  const runningEmulatorIds = new Set(state.devices.map(d => d.emulatorId).filter(Boolean))
  const bootedOrcaEmulators = state.orcaEmulators.filter(d => d.state === 'booted')
  const hasBootedIosSimulator =
    state.devices.some(d => d.platformType === 'ios' && d.emulator) ||
    bootedOrcaEmulators.some(o => o.backend === 'ios')
  const hasAnyOrcaIosSimulator = state.orcaEmulators.some(o => o.backend === 'ios')
  const offlineEmulators = state.emulators.filter(e => {
    if (e.id === 'apple_ios_simulator' && (hasBootedIosSimulator || hasAnyOrcaIosSimulator)) return false
    return !runningEmulatorIds.has(e.id) && !bootedOrcaEmulators.some(o => o.id === e.id || o.name === e.name)
  })

  const offlineOrcaIds = new Set<string>()
  const sdkVirtualDevices: { id: string; name: string; detail: string }[] = []
  for (const dev of state.orcaEmulators) {
    if (dev.state === 'booted' || runningDeviceIds.has(dev.id) || runningEmulatorIds.has(dev.id)) continue
    offlineOrcaIds.add(dev.id)
    const meta = dev.osVersion
      ? `Android ${dev.osVersion}${dev.apiLevel ? ` (API ${dev.apiLevel})` : ''}`
      : dev.apiLevel
        ? `Android API ${dev.apiLevel}`
        : dev.detail || dev.backend.toUpperCase()
    sdkVirtualDevices.push({
      id: dev.id,
      name: dev.name,
      detail: `${meta} · ${dev.state} · click to boot headless & attach in Orca`
    })
  }
  for (const emu of offlineEmulators) {
    if (offlineOrcaIds.has(emu.id)) continue
    sdkVirtualDevices.push({
      id: emu.id,
      name: emu.name,
      detail: `${emu.platform} · click to boot headless & attach in Orca`
    })
  }

  return (
    <Stack gap="md">
      <OrcaEmulatorCard idle={idle} />

      <Card title="Connected Flutter devices" description="Click any device to select it as the run target (mobile devices also attach in Orca).">
        <Stack gap="sm">
          {state.devices.length ? (
            <List label="Connected devices">
              {state.devices.map(device => {
                const isMobile = device.platformType === 'android' || device.platformType === 'ios'
                const isPhysicalIos = device.platformType === 'ios' && !device.emulator
                const attachSuffix = isPhysicalIos
                  ? ' · click to open iPhone Mirroring'
                  : isMobile
                    ? attachedSet.has(device.id)
                      ? ' · attached in Orca'
                      : ' · click to attach in Orca'
                    : ''
                return (
                  <ListItem
                    key={device.id}
                    title={device.name}
                    description={`${device.platform}${device.emulator ? ' · emulator' : ''} · ${device.id}${attachSuffix}`}
                    icon={device.emulator ? 'layers' : device.platform.startsWith('web') ? 'globe' : 'rocket'}
                    current={device.id === target}
                    disabled={!idle}
                    onPress={() => {
                      actions.useDevice(device.id)
                      if (isMobile) void actions.attachOrcaEmulator(device.id)
                    }}
                  />
                )
              })}
            </List>
          ) : (
            <Text muted size="sm">No connected devices found yet. Pick an SDK emulator below or connect a phone via USB/Wi-Fi, then refresh.</Text>
          )}
          <Row gap="sm" justify="between" align="center" wrap>
            {target ? <Badge tone="accent">{`Target: ${targetDevice?.name ?? target}`}</Badge> : <Text muted size="xs">Select a device as run target.</Text>}
            <Row gap="xs">
              {targetCanAttach || targetIsPhysicalIos ? (
                <Button
                  size="sm"
                  variant="outline"
                  icon="layers"
                  tooltip={targetIsPhysicalIos ? 'Open macOS iPhone Mirroring for this physical iPhone' : 'Attach this target device in Orca Emulator'}
                  disabled={!idle}
                  onPress={() => actions.attachOrcaEmulator(target)}
                >
                  {targetIsPhysicalIos ? 'iPhone Mirroring' : 'Show in Orca'}
                </Button>
              ) : null}
              <Button size="sm" variant="outline" icon="refresh" disabled={!idle} onPress={actions.refresh}>Refresh</Button>
            </Row>
          </Row>
        </Stack>
      </Card>

      {state.physicalIosDevices.length > 0 ? (
        <Card title="Paired Physical iPhones (Xcode)" description="Paired iOS devices detected via Xcode (devicectl). Click to open macOS iPhone Mirroring.">
          <List label="Physical iPhones">
            {state.physicalIosDevices.map(dev => {
              const connectedFlutter = state.devices.find(d => d.id === dev.udid || d.id === dev.identifier)
              const meta = [
                dev.model,
                dev.osVersion ? `iOS ${dev.osVersion}` : null,
                dev.tunnelState,
                dev.developerMode && dev.developerMode !== 'enabled' ? 'Developer Mode off' : null
              ]
                .filter(Boolean)
                .join(' · ')
              return (
                <ListItem
                  key={dev.udid}
                  title={dev.name}
                  description={`${meta} · ${dev.udid} · click to open iPhone Mirroring`}
                  icon="rocket"
                  current={connectedFlutter?.id === target}
                  disabled={!idle}
                  onPress={() => {
                    if (connectedFlutter) actions.useDevice(connectedFlutter.id)
                    void actions.attachOrcaEmulator(dev.udid)
                  }}
                />
              )
            })}
          </List>
        </Card>
      ) : null}

      {sdkVirtualDevices.length > 0 ? (
        <Card title="SDK Emulators & Simulators" description="Click any offline virtual device to start it headless and attach directly into Orca.">
          <List label="SDK emulators">
            {sdkVirtualDevices.map(dev => (
              <ListItem
                key={dev.id}
                title={dev.name}
                description={dev.detail}
                icon="layers"
                disabled={!idle}
                onPress={() => void actions.attachOrcaEmulator(dev.id)}
              />
            ))}
          </List>
        </Card>
      ) : null}

      {state.enablablePlatforms.length > 0 ? (
        <Card title="Enable platforms" description="Devices exist for these platforms, but your project doesn't have their folders yet.">
          <List label="Enable platforms">
            {state.enablablePlatforms.map(platform => (
              <ListItem
                key={platform}
                icon="add"
                title={`Enable ${platform} for this project`}
                description={`flutter create --platforms ${platform} --empty .`}
                disabled={disabled}
                onPress={() => void actions.enablePlatform(platform)}
              />
            ))}
          </List>
        </Card>
      ) : null}

      <Collapsible title="Flutter emulators & AVD manager" description="Launch via flutter emulators or create an Android emulator from installed images.">
        <Stack gap="md">
          <Stack gap="sm">
            <Select
              label="Emulator"
              value={read(emulatorId)}
              placeholder={offlineEmulators.length || state.emulators.length ? 'Choose an emulator' : 'Refresh to find emulators'}
              disabled={disabled}
              options={(offlineEmulators.length ? offlineEmulators : state.emulators).map(emulator => ({
                value: emulator.id,
                label: `${emulator.name} · ${emulator.platform}`
              }))}
              onChange={value => set(emulatorId, value)}
            />
            <Button size="sm" variant="outline" icon="play" disabled={disabled || !read(emulatorId)} onPress={actions.launchEmulator}>
              Launch via Flutter
            </Button>
          </Stack>
          <Stack gap="sm">
            <Text size="sm" weight="medium">Create Android emulator</Text>
            <Grid minItemWidth="sm" gap="sm">
              <Input label="Name" value={read(emulatorName)} maxLength={50} disabled={disabled} onChange={value => set(emulatorName, value)} />
              <Select label="System image" value={read(imageId)} placeholder="No installed images" disabled={disabled} options={state.images.map(image => ({ value: image.id, label: image.label }))} onChange={value => set(imageId, value)} />
            </Grid>
            <Button size="sm" variant="outline" icon="add" disabled={disabled || !read(imageId) || !read(emulatorName)} onPress={actions.createEmulator}>Create emulator</Button>
            <Link href="https://developer.android.com/studio/run/managing-avds">Android virtual device setup</Link>
          </Stack>
        </Stack>
      </Collapsible>

      <Location />
    </Stack>
  )
}
