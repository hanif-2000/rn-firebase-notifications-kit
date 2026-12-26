// Tests for 0.4.10: `doctor --strict`, complete output in a pipe, and the package.json export.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/rn-firebase-notifications-kit.js', import.meta.url));
const PACKAGE_JSON = fileURLToPath(new URL('../package.json', import.meta.url));
const DEPS = { '@react-native-firebase/app': '^23.0.0', '@react-native-firebase/messaging': '^23.0.0', '@notifee/react-native': '^9.0.0' };
const SERVICES = (pkg) => JSON.stringify({ client: [{ client_info: { android_client_info: { package_name: pkg } } }] });

/** Write a project tree from { 'relative/path': 'contents' } and return its folder. */
function project(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rnfnk-'));
  for (const [name, contents] of Object.entries(files)) {
    const full = path.join(dir, name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, contents);
  }
  return dir;
}

const healthy = () => ({
  'package.json': JSON.stringify({ name: 'app', dependencies: DEPS }),
  'index.js': "import { registerBackgroundHandler } from 'rn-firebase-notifications-kit';\nregisterBackgroundHandler();\n",
  'android/build.gradle': "buildscript { dependencies { classpath 'com.google.gms:google-services:4.4.2' } }",
  'android/app/build.gradle': "apply plugin: 'com.google.gms.google-services'\nandroid { defaultConfig { applicationId \"com.demo.app\" } }",
  'android/app/google-services.json': SERVICES('com.demo.app'),
  'android/app/src/main/AndroidManifest.xml': '<manifest><uses-permission android:name="android.permission.POST_NOTIFICATIONS" /></manifest>',
  'ios/Demo/GoogleService-Info.plist': '<plist/>',
  'ios/Demo/Demo.entitlements': '<key>aps-environment</key><string>development</string>',
  'ios/Demo/Info.plist': '<key>UIBackgroundModes</key><array><string>remote-notification</string></array>',
  'ios/Demo/AppDelegate.swift': 'FirebaseApp.configure()',
});

/** Healthy except for the iOS background mode, which is a warning. */
const warningOnly = () => ({ ...healthy(), 'ios/Demo/Info.plist': '<plist/>' });
/** Healthy except for the missing Notifee dependency, which is a failure. */
const failing = () => ({ ...healthy(), 'package.json': JSON.stringify({ name: 'app', dependencies: { '@react-native-firebase/app': '1', '@react-native-firebase/messaging': '1' } }) });

const run = (...args) => spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const summary = (dir, ...flags) => JSON.parse(run('doctor', dir, '--json', ...flags).stdout).summary;

test('--strict: a project with only warnings exits 0 without it and 1 with it', () => {
  const dir = project(warningOnly());
  const { failed, warnings } = summary(dir);
  assert.equal(failed, 0, 'the fixture has no failures');
  assert.ok(warnings > 0, 'the fixture has a warning');
  assert.equal(run('doctor', dir).status, 0);
  assert.equal(run('doctor', dir, '--json').status, 0);
  assert.equal(run('doctor', dir, '--strict').status, 1);
  assert.equal(run('doctor', '--strict', dir).status, 1, 'flag before the path');
  assert.equal(run('doctor', dir, '--strict', '--json').status, 1);
});

test('--strict: a project with no warnings and no failures exits 0', () => {
  const dir = project(healthy());
  assert.deepEqual(summary(dir, '--strict'), { passed: 10, failed: 0, warnings: 0 });
  assert.equal(run('doctor', dir, '--strict').status, 0);
  assert.equal(run('doctor', dir, '--strict', '--json').status, 0);
});

test('--strict: failures and usage errors keep their exit codes', () => {
  const dir = project(failing());
  assert.equal(run('doctor', dir).status, 1);
  assert.equal(run('doctor', dir, '--strict').status, 1);
  assert.equal(run('doctor', path.join(os.tmpdir(), 'does-not-exist-rnfnk'), '--strict').status, 2);
  assert.equal(run('doctor', dir, '--strict', '--wat').status, 2);
  assert.equal(run('doctor', dir, '--strict', '--platform', 'web').status, 2);
  assert.equal(run('--strict').status, 2, 'no command');
});

test('--strict: only the exit code changes, the report is the same', () => {
  const dir = project(warningOnly());
  assert.equal(run('doctor', dir, '--strict').stdout, run('doctor', dir).stdout);
  assert.equal(run('doctor', dir, '--strict', '--json').stdout, run('doctor', dir, '--json').stdout);
});

test('--strict: a platform that was not checked does not count', () => {
  // The warning is on iOS, so an Android-only run has nothing to stop on.
  const dir = project(warningOnly());
  assert.equal(run('doctor', dir, '--strict', '--platform', 'android').status, 0);
  assert.equal(run('doctor', dir, '--strict', '--platform', 'ios').status, 1);
});

test('--help lists --strict, and exit codes of --help, --version and no arguments are unchanged', () => {
  const help = run('--help');
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--strict/);
  assert.equal(help.stderr, '');
  const version = run('--version');
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8')).version);
  const bare = run();
  assert.equal(bare.status, 2);
  assert.match(bare.stdout, /Usage:/);
  const unknown = run('doctor', '--wat');
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout, '');
  assert.match(unknown.stderr, /Unknown option: --wat/);
  assert.match(unknown.stderr, /Run with --help to see usage\./);
});

test('a report larger than a pipe buffer is written completely', () => {
  // 12000 product flavors make the "matches the app id" detail a few hundred KB. With process.exit()
  // right after console.log, a piped report this long was cut off on macOS.
  const files = healthy();
  const flavors = Array.from({ length: 12000 }, (_, i) => `    flavor${i} { applicationId "com.demo.flavor${i}" }`).join('\n');
  files['android/app/build.gradle'] = `apply plugin: 'com.google.gms.google-services'\nandroid { productFlavors {\n${flavors}\n} }`;
  files['android/app/google-services.json'] = SERVICES('com.other.app');
  const dir = project(files);

  const json = run('doctor', dir, '--json');
  assert.equal(json.status, 1);
  assert.ok(json.stdout.length > 128 * 1024, `expected a large report, got ${json.stdout.length} characters`);
  const report = JSON.parse(json.stdout);
  assert.equal(report.checks.find((c) => c.id === 'android-package').status, 'fail');
  assert.match(json.stdout, /com\.demo\.flavor11999/);

  const text = run('doctor', dir);
  assert.equal(text.status, 1);
  assert.match(text.stdout, /\d+ passed · \d+ failed · \d+ warnings?\s*$/, 'the summary line at the end is there');
});

test('package.json is exported, and the other exports are unchanged', () => {
  const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
  assert.deepEqual(pkg.exports, {
    '.': { types: './src/index.d.ts', default: './src/index.js' },
    './core': { types: './src/core.d.ts', default: './src/core.js' },
    './doctor': { types: './src/doctor.d.ts', default: './src/doctor.js' },
    './package.json': './package.json',
  });
  // The package resolves its own name through "exports", the same way a consumer does.
  const require = createRequire(import.meta.url);
  assert.equal(require.resolve(`${pkg.name}/package.json`), PACKAGE_JSON);
  assert.equal(require(`${pkg.name}/package.json`).version, pkg.version);
});
