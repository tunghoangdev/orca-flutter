import { defineCheck } from 'orca/testing'
import { emptySnapshot } from './types.ts'
import { previewSnapshot, runningSession } from './fixtures.ts'

const ready = previewSnapshot()
const running = { ...ready, sessions: [runningSession()] }
const tree = {
  root: {
    id: 'w',
    label: 'MyApp',
    file: 'lib/main.dart',
    line: 12,
    column: 5,
    children: [
      {
        id: 'w.0',
        label: 'HomePage',
        file: 'lib/home.dart',
        line: 8,
        column: 3,
        children: [{ id: 'w.0.0', label: 'Text "Hello"', file: 'lib/home.dart', line: 20, column: 11, children: [] }]
      }
    ]
  }
}

export default defineCheck({
  empty: { requests: { 'tools.snapshot': () => emptySnapshot() } },
  ready: { requests: { 'tools.snapshot': () => ready } },
  running: { requests: { 'tools.snapshot': () => running } },
  problems: {
    requests: {
      'tools.snapshot': () => ({
        ...ready,
        problems: {
          status: 'ready' as const,
          updatedAt: Date.now(),
          error: '',
          counts: { error: 1, warning: 1, info: 1 },
          items: [
            { severity: 'error' as const, type: 'COMPILE_TIME_ERROR', code: 'undefined_identifier', file: 'lib/main.dart', display: 'lib/main.dart', line: 24, column: 12, message: "Undefined name 'counter'." },
            { severity: 'warning' as const, type: 'STATIC_WARNING', code: 'unused_import', file: 'lib/home.dart', display: 'lib/home.dart', line: 2, column: 8, message: "Unused import: 'package:flutter/cupertino.dart'." },
            { severity: 'info' as const, type: 'LINT', code: 'prefer_const_constructors', file: 'lib/home.dart', display: 'lib/home.dart', line: 42, column: 16, message: 'Use const with the constructor to improve performance.' }
          ]
        }
      })
    },
    persisted: { plugin: { tab: 'problems' } }
  },
  inspector: { requests: { 'tools.snapshot': () => running, 'tools.widgetTree': () => tree }, persisted: { plugin: { tab: 'inspector' } } },
  build: { requests: { 'tools.snapshot': () => ready }, persisted: { plugin: { tab: 'build' } } },
  devices: { requests: { 'tools.snapshot': () => ready }, persisted: { plugin: { tab: 'devices' } } },
  checks: {
    requests: {
      'tools.snapshot': () => ({
        ...ready,
        jobs: [{ id: 'job-1', workspaceId: 'preview', projectPath: '.', title: 'Format Dart files  ·  dart format .', status: 'passed' as const, code: 0, startedAt: 0, finishedAt: 4_000, output: 'Formatted 12 files (0 changed).' }]
      })
    },
    persisted: { plugin: { tab: 'checks' } }
  },
  packages: {
    requests: {
      'tools.snapshot': () => ({
        ...ready,
        packages: [
          { name: 'http', kind: 'direct' as const, current: '1.2.0', upgradable: '1.2.2', resolvable: '1.2.2', latest: '1.2.2', discontinued: false, advisory: false },
          { name: 'go_router', kind: 'direct' as const, current: '14.2.0', upgradable: '14.8.1', resolvable: '16.0.0', latest: '16.0.0', discontinued: false, advisory: false }
        ]
      })
    },
    persisted: { plugin: { tab: 'packages' } }
  },
  tests: {
    requests: {
      'tools.snapshot': () => ({
        ...ready,
        tests: {
          running: false,
          log: '',
          coverage: 87.2,
          startedAt: 0,
          finishedAt: 9000,
          counts: { idle: 0, running: 0, passed: 2, failed: 1, skipped: 0 },
          tree: [
            {
              key: 'test/cart_test.dart',
              name: 'cart_test.dart',
              kind: 'file' as const,
              file: 'test/cart_test.dart',
              fullName: '',
              line: null,
              status: 'failed' as const,
              output: '',
              children: [
                { key: 'test/cart_test.dart::adds items', name: 'adds items', kind: 'test' as const, file: 'test/cart_test.dart', fullName: 'adds items', line: 7, status: 'passed' as const, output: '', children: [] },
                { key: 'test/cart_test.dart::applies discount', name: 'applies discount', kind: 'test' as const, file: 'test/cart_test.dart', fullName: 'applies discount', line: 14, status: 'failed' as const, output: 'Expected: <90.0>\n  Actual: <100.0>', children: [] }
              ]
            }
          ]
        }
      })
    },
    persisted: { plugin: { tab: 'tests' } }
  },
  dartPackage: { requests: { 'tools.snapshot': () => ({ ...ready, projects: [{ ...ready.projects[0], kind: 'dart' as const }] }) } }
})
