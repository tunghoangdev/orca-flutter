// Worker entry: wires panel requests, palette commands, events and editor.save.before hook to FlutterTools.
import type { OrcaWorkerApi } from 'orca/worker'
import './protocol.ts'
import { FlutterTools } from './service.ts'
import type { TaskAction } from './types.ts'

let tools: FlutterTools | undefined
const ok = { ok: true as const }
let guard: ((error: unknown) => void) | undefined

export default function activate(orca: OrcaWorkerApi): void {
  guard = error => {
    try {
      orca.log(`Unexpected error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    } catch {
      // logging must not throw
    }
  }
  process.on('unhandledRejection', guard)
  process.on('uncaughtException', guard)

  const service = new FlutterTools(orca)
  tools = service
  // Start env + stale-pid init in background so all panel handlers and commands register synchronously on activate.
  void service.init().catch(err => orca.log(`Init warning: ${String(err)}`))

  const { handle } = orca.panels

  handle('tools.snapshot', input => service.snapshot(input))
  handle('tools.refresh', (input, { signal }) => service.refresh(input, signal))
  handle('tools.options', async input => { await service.saveOptions(input, input.options); return ok })
  handle('tools.config', async input => { await service.saveConfig(input, input.name, input.options); return ok })
  handle('tools.run', async input => { await service.run(input, input.options, input.attach === true ? 'attach' : 'run'); return ok })
  handle('tools.rerun', async input => { await service.rerun(input); return ok })
  handle('tools.control', async input => { await service.control(input, input.action); return ok })
  handle('tools.task', async input => { await service.task(input, input.action); return ok })
  handle('tools.analyze', async input => { await service.analyze(input); return ok })
  handle('tools.build', async input => { await service.build(input, input.build, input.options); return ok })
  handle('tools.cancel', async input => { await service.cancel(input, input.jobId); return ok })
  handle('tools.launchEmulator', async input => { await service.launchEmulator(input, input.emulatorId); return ok })
  handle('tools.createEmulator', async input => { await service.createEmulator(input, input.name, input.imageId); return ok })
  handle('tools.refreshOrcaEmulators', async input => { await service.refreshOrcaEmulators(input); return ok })
  handle('tools.attachOrcaEmulator', async input => ({ ok: true as const, message: await service.attachOrcaEmulator(input, input.deviceId) }))
  handle('tools.detachOrcaEmulator', async input => ({ ok: true as const, message: await service.detachOrcaEmulator(input, input.deviceId, input.shutdown === true) }))
  handle('tools.setSetting', async input => { await service.setSetting(input.key, input.value); return ok })
  handle('tools.enablePlatform', async input => { await service.enablePlatform(input, input.platform); return ok })
  handle('tools.widgetTree', async input => ({ root: await service.widgetTree(input) }))
  handle('tools.toggle', async input => { await service.toggle(input, input.toggle, input.enabled); return ok })
  handle('tools.openFile', async input => { await service.openFile(input, input.file, input.line, input.column); return ok })
  handle('tools.openDevTools', async input => ({ ok: true as const, message: await service.openDevTools(input, input.page, input.newTab === true) }))
  handle('tools.openOutput', async input => ({ ok: true as const, message: await service.openOutputTab(input) }))
  handle('tools.widgetPreview', async input => ({ ok: true as const, message: await service.widgetPreview(input) }))
  handle('tools.copyUri', async input => ({ ok: true as const, message: await service.copyUri(input, input.kind) }))
  handle('tools.openExternalIde', async input => ({ ok: true as const, message: await service.openExternalIde(input, input.ide) }))
  handle('tools.packages', async input => { await service.checkPackages(input); return ok })
  handle('tools.pub', async input => { await service.pub(input, input.action, input.name, input.dev === true); return ok })
  handle('tools.openPubspec', async input => { await service.openPubspec(input); return ok })
  handle('tools.override', async input => { await service.override(input, input.kind, input.value); return ok })
  handle('tools.dump', async input => ({ text: await service.dump(input, input.kind) }))
  handle('tools.screenshot', async input => { await service.screenshot(input); return ok })
  handle('tools.location', async input => { await service.setLocation(input, input.deviceId, input.latitude, input.longitude); return ok })
  handle('tools.runTests', async input => { await service.runTests(input, input); return ok })
  handle('tools.cancelTests', async input => { await service.cancelTests(input); return ok })
  handle('tools.openTest', async input => { await service.openTest(input, input.file, input.line); return ok })
  handle('tools.create', async input => { await service.createProject(input.workspaceId, input); return ok })

  orca.events.on('workspace.changed', () => void service.onWorkspaceFocusChanged().catch(() => {}))
  orca.events.on('workspace.removed', event => service.removeWorkspace(event.workspaceId))

  // VS Code-like explicit save hook: Format on Save, Hot Reload on Save, and Auto-Analyze Problems on Save.
  orca.hooks.on('editor.save.before', async (event, next) => {
    if (!event.path.endsWith('.dart')) return
    const { formatted } = await service.handleBeforeSave(event)
    if (formatted !== undefined) return next({ ...event, text: formatted })
  })

  const command = (
    id: string,
    action: (selection: Awaited<ReturnType<FlutterTools['paletteSelection']>>) => Promise<unknown>,
    done: string | ((result: unknown) => string),
    preferActive = false
  ) =>
    orca.commands.register(id, async () => {
      try {
        const result = await action(await service.paletteSelection(preferActive))
        return typeof done === 'function' ? done(result) : done
      } catch (error) {
        orca.log(`Command ${id} failed: ${error instanceof Error ? error.message : String(error)}`)
        throw error
      }
    })

  const panelHint = 'Open the Flutter & Dart panel for details.'

  command('flutter.refresh', selection => service.refresh(selection), 'Projects and devices refreshed.')
  command('flutter.run', selection => service.runSaved(selection), `Flutter app starting. ${panelHint}`)
  command('flutter.runProfile', selection => service.runSaved(selection, 'profile'), `Flutter app starting in profile mode. ${panelHint}`)
  command('flutter.runRelease', selection => service.runSaved(selection, 'release'), `Flutter app starting in release mode. ${panelHint}`)
  command('flutter.attach', selection => service.attachSaved(selection), `Attaching to the running app. ${panelHint}`)
  command('flutter.rerun', selection => service.rerun(selection), `Rerunning Flutter app. ${panelHint}`, true)
  command('flutter.openDevTools', selection => service.openDevTools(selection, 'network'), res => String(res), true)
  command('flutter.openOutput', selection => service.openOutputTab(selection), res => String(res), true)
  command('flutter.widgetPreview', selection => service.widgetPreview(selection), res => String(res))
  command('flutter.attachEmulator', selection => service.attachOrcaEmulator(selection), res => String(res))
  command('flutter.screenshot', selection => service.screenshot(selection), 'Screenshot requested; it opens when saved.', true)
  command('flutter.copyVmServiceUri', selection => service.copyUri(selection, 'vm'), res => String(res), true)
  command('flutter.copyDtdUri', selection => service.copyUri(selection, 'dtd'), res => String(res))
  command('flutter.openInXcode', selection => service.openExternalIde(selection, 'xcode'), res => String(res))
  command('flutter.openInAndroidStudio', selection => service.openExternalIde(selection, 'android-studio'), res => String(res))
  orca.commands.register('flutter.nextDevice', async () => {
    try {
      return `Run target: ${await service.nextDevice(await service.paletteSelection())}`
    } catch (error) {
      orca.log(`Command flutter.nextDevice failed: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
  })

  for (const action of ['reload', 'restart', 'stop'] as const) {
    command(`flutter.${action}`, selection => service.control(selection, action), `Flutter ${action} requested.`, true)
  }

  command('dart.analyze', selection => service.analyze(selection), res => {
    const p = res as { counts?: { error: number; warning: number; info: number } }
    const e = p?.counts?.error ?? 0
    const w = p?.counts?.warning ?? 0
    return e || w ? `Analyze done: ${e} error(s), ${w} warning(s). ${panelHint}` : 'Analyze done: no problems found!'
  })

  command('dart.test', selection => service.runTests(selection, { keys: [] }), `Tests started. ${panelHint}`)
  command('dart.testFailed', selection => service.runTests(selection, { keys: [], failed: true }), `Re-running failed tests. ${panelHint}`)
  command('dart.coverage', selection => service.runTests(selection, { keys: [], coverage: true }), `Tests with coverage started. ${panelHint}`)
  command('flutter.build', selection => service.runBuild(selection), `Build started. ${panelHint}`)

  const tasks: [string, Exclude<TaskAction, 'analyze'>][] = [
    ['dart.format', 'format'],
    ['dart.fix', 'fix'],
    ['dart.pubGet', 'pub-get'],
    ['dart.pubUpgrade', 'pub-upgrade'],
    ['dart.codegen', 'codegen'],
    ['flutter.clean', 'clean'],
    ['flutter.genL10n', 'gen-l10n'],
    ['flutter.doctor', 'doctor'],
    ['flutter.upgrade', 'sdk-upgrade']
  ]
  for (const [id, action] of tasks) {
    command(id, selection => service.task(selection, action), `Task started. ${panelHint}`)
  }
}

export async function deactivate(): Promise<void> {
  await tools?.dispose()
  tools = undefined
  if (guard) {
    process.off('unhandledRejection', guard)
    process.off('uncaughtException', guard)
    guard = undefined
  }
}
