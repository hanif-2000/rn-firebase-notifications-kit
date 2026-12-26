import fs from 'node:fs';
import path from 'node:path';

/** File contents, or null when it cannot be read. A UTF-8 byte order mark (some Windows editors add one) is dropped. */
const read = (file) => { try { return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch { return null; } };
const exists = (file) => fs.existsSync(file);
const SKIP_DIRS = new Set(['node_modules', 'Pods', 'build', 'DerivedData', '.git', '.gradle']);

/** Files under `dir` (bounded depth) whose name passes `test`. */
function findFiles(dir, test, depth = 4) {
  const found = [];
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return found; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (depth > 0 && !SKIP_DIRS.has(entry.name)) found.push(...findFiles(full, test, depth - 1));
    } else if (test(entry.name)) found.push(full);
  }
  return found;
}

/**
 * Source without comments, so a commented-out call or plugin line is not counted.
 * String literals are copied as they are: `//` in a URL and `/*` in a glob such as 'META-INF/*.kotlin_module'
 * do not start a comment. `quotes` lists the string delimiters of the language (a backtick only in JS / TS).
 */
function stripComments(source, quotes = '\'"`') {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const char = source[i];
    const next = source[i + 1];
    if (char === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n' && source[i] !== '\r') i++;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      i = end === -1 ? source.length : end + 2;
    } else if (quotes.includes(char)) {
      // Copy up to the closing quote. A ' or " string cannot run past its line, so a stray apostrophe
      // (JSX text, a regex literal) costs one line at most.
      let j = i + 1;
      while (j < source.length && source[j] !== char) {
        if (source[j] === '\\') j++;
        else if (char !== '`' && (source[j] === '\n' || source[j] === '\r')) break;
        j++;
      }
      j = Math.min(j + 1, source.length);
      out += source.slice(i, j);
      i = j;
    } else {
      out += char;
      i++;
    }
  }
  return out;
}
/** Gradle (Groovy / Kotlin), Swift and Objective-C have no backtick strings. */
const stripNativeComments = (source) => stripComments(source, '\'"');

const HANDLER = /registerBackgroundHandler\s*\(|setBackgroundMessageHandler\s*\(/;
const SOURCE_EXT = ['.js', '.jsx', '.ts', '.tsx'];
const PLATFORM_EXT = ['', '.android', '.ios', '.native'];
const MAX_IMPORT_DEPTH = 3;
const MAX_IMPORT_FILES = 200;

/**
 * Module specifiers a source file loads: `import … from 'x'`, `import 'x'`, `export … from 'x'`,
 * `require('x')` and `import('x')`.
 */
function moduleSpecifiers(source) {
  const pattern = /(?:\bimport\s+(?:[^'"]*?\sfrom\s+)?|\bexport\s+[^'"]*?\sfrom\s+|\brequire\s*\(\s*|\bimport\s*\(\s*)['"]([^'"\n]+)['"]/g;
  return [...new Set([...source.matchAll(pattern)].map((m) => m[1]))];
}

/** The source file at `base` (a path with or without extension), the way Metro would look for it; null for assets and misses. */
function resolveFile(base) {
  const candidates = [];
  const ext = path.extname(base);
  if (SOURCE_EXT.includes(ext)) {
    candidates.push(base);
    // TypeScript projects may write the specifier with the extension of the compiled file: './push.js' is push.ts.
    const bare = base.slice(0, -ext.length);
    for (const platform of PLATFORM_EXT) for (const other of SOURCE_EXT) candidates.push(`${bare}${platform}${other}`);
  }
  for (const platform of PLATFORM_EXT) for (const other of SOURCE_EXT) candidates.push(`${base}${platform}${other}`);
  for (const platform of PLATFORM_EXT) for (const other of SOURCE_EXT) candidates.push(path.join(base, `index${platform}${other}`));
  return candidates.find((f) => exists(f) && fs.statSync(f).isFile()) ?? null;
}

const isRelative = (spec) => /^\.{1,2}\//.test(spec);

/** The npm package a bare specifier names: 'pkg/sub' → 'pkg', '@scope/pkg/sub' → '@scope/pkg'. */
const packageOf = (spec) => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');

/**
 * Where a specifier that is not relative leads:
 *   { external: true }  a package from node_modules (or a Node built-in); its code is not searched
 *   { file }            a project file reached through the usual path aliases ('@/x', '~/x', 'src/x')
 *   {}                  cannot tell: an alias (babel module-resolver, tsconfig paths) this check cannot read
 */
function resolveBare(root, pkg, spec) {
  if (spec.startsWith('node:')) return { external: true };
  const name = packageOf(spec);
  const listed = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}), ...(pkg.peerDependencies || {}), ...(pkg.optionalDependencies || {}) };
  if (listed[name]) return { external: true };
  // Installed without being listed (a dependency of a dependency, or hoisted to a monorepo root).
  for (let dir = root; ; dir = path.dirname(dir)) {
    if (exists(path.join(dir, 'node_modules', name))) return { external: true };
    if (path.dirname(dir) === dir) break;
  }
  const rest = spec.replace(/^[@~]\//, '');
  const file = resolveFile(path.join(root, rest)) ?? resolveFile(path.join(root, 'src', rest));
  return file ? { file } : {};
}

/**
 * Look for the background-handler call in the entry file and in the project files it imports
 * (module-level code of an imported file runs in the headless task too).
 * `complete` is false when the search could not read everything: it stopped at its depth / file limit,
 * or a file imports through an alias that could not be followed (those specifiers are in `unfollowed`).
 */
function findBackgroundHandler(entry, root, pkg) {
  const seen = new Set([entry]);
  const unfollowed = new Set();
  let level = [entry];
  let complete = true;
  for (let depth = 0; level.length > 0; depth++) {
    const next = [];
    for (const file of level) {
      const source = stripComments(read(file) || '');
      if (HANDLER.test(source)) return { file, complete: true, unfollowed: [] };
      for (const spec of moduleSpecifiers(source)) {
        let target;
        if (isRelative(spec)) target = resolveFile(path.resolve(path.dirname(file), spec));
        else {
          const bare = resolveBare(root, pkg, spec);
          if (bare.external) continue;
          target = bare.file;
          if (!target) { unfollowed.add(spec); complete = false; continue; }
        }
        if (!target || seen.has(target)) continue;
        if (depth >= MAX_IMPORT_DEPTH || seen.size >= MAX_IMPORT_FILES) { complete = false; continue; }
        seen.add(target);
        next.push(target);
      }
    }
    level = next;
  }
  return { file: null, complete, unfollowed: [...unfollowed] };
}

const DEPS = ['@react-native-firebase/app', '@react-native-firebase/messaging', '@notifee/react-native'];

function checkJs(root, pkg, add) {
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  const missing = DEPS.filter((name) => !deps[name]);
  add('deps', missing.length ? 'fail' : 'pass', 'Firebase Messaging and Notifee are installed',
    missing.length ? `Missing: ${missing.join(', ')}` : null,
    missing.length ? `npm install ${missing.join(' ')}` : null);

  const candidates = [pkg.main, 'index.js', 'index.ts', 'index.tsx'].filter(Boolean).map((f) => path.join(root, f));
  const entry = candidates.find((f) => exists(f) && fs.statSync(f).isFile());
  if (!entry) {
    add('entry', 'warn', 'Background handler is registered in the entry file',
      'Could not find the entry file (index.js) to check.', null);
    return;
  }
  const title = 'Background handler is registered in the entry file';
  const name = path.relative(root, entry);
  const fix = `Add to ${name}, above AppRegistry.registerComponent:\n  import { registerBackgroundHandler } from 'rn-firebase-notifications-kit';\n  registerBackgroundHandler();`;
  const { file, complete, unfollowed } = findBackgroundHandler(entry, root, pkg);
  if (file === entry) add('entry', 'pass', title, null, null);
  else if (file) add('entry', 'pass', title, `Found in ${path.relative(root, file)}, which ${name} imports.`, null);
  else if (complete) {
    add('entry', 'fail', title,
      `Neither ${name} nor the project files it imports register a background handler, so messages that arrive while the app is in the background or killed are not handled on Android.`, fix);
  } else if (unfollowed.length) {
    // Not proven either way: some imports go through an alias this check cannot resolve.
    const shown = unfollowed.slice(0, 5).map((spec) => `'${spec}'`).join(', ');
    add('entry', 'warn', title,
      `No background handler was found in ${name} or the files it imports, but ${unfollowed.length === 1 ? 'one import' : 'some imports'} could not be followed (${shown}${unfollowed.length > 5 ? ', …' : ''}). It may be registered there; if it is not, background and killed-state messages are not handled on Android.`, fix);
  } else {
    // Not proven either way: the import graph is larger than what was read.
    add('entry', 'warn', title,
      `No background handler was found in ${name} or the files it imports (searched ${MAX_IMPORT_DEPTH} levels deep, up to ${MAX_IMPORT_FILES} files). It may be registered deeper; if it is not, background and killed-state messages are not handled on Android.`, fix);
  }
}

function checkAndroid(root, pkg, add) {
  const app = path.join(root, 'android', 'app');
  // The Google services plugin reads android/app/google-services.json, or one per product flavor / build type
  // from android/app/src/<name>/ (and android/app/src/<flavor>/<buildType>/).
  const rel = (file) => path.relative(root, file).split(path.sep).join('/');
  const servicesFiles = [path.join(app, 'google-services.json'), ...findFiles(path.join(app, 'src'), (name) => name === 'google-services.json', 2).sort()]
    .map((file) => ({ file, text: read(file) }))
    .filter((f) => f.text !== null);
  const services = servicesFiles.length > 0;
  const inVariants = services && servicesFiles[0].file !== path.join(app, 'google-services.json');
  add('android-services', services ? 'pass' : 'fail', 'android/app/google-services.json exists',
    services ? (inVariants ? `Found per flavor / build type: ${servicesFiles.map((f) => rel(f.file)).join(', ')}.` : null) : 'Firebase cannot start on Android without it.',
    services ? null : 'Firebase console → Project settings → your Android app → download google-services.json into android/app/');

  const gradle = (...parts) => stripNativeComments(read(path.join(root, 'android', ...parts)) ?? read(path.join(root, 'android', ...parts.slice(0, -1), `${parts.at(-1)}.kts`)) ?? '');
  const appGradle = gradle('app', 'build.gradle');
  const rootGradle = gradle('build.gradle');
  const settingsGradle = gradle('settings.gradle');
  const catalog = read(path.join(root, 'android', 'gradle', 'libs.versions.toml')) ?? '';

  if (services) {
    const packages = new Set();
    for (const { text } of servicesFiles) {
      try {
        for (const client of JSON.parse(text).client || []) {
          const name = client?.client_info?.android_client_info?.package_name;
          if (name) packages.add(name);
        }
      } catch { /* reported below when no file could be read */ }
    }
    // defaultConfig and every product flavor may set its own applicationId: one of them has to be in the file(s).
    const appIds = [...new Set([...appGradle.matchAll(/\bapplicationId\s*=?\s*\(?\s*["']([^"']+)["']/g)].map((m) => m[1]))];
    const matching = appIds.filter((id) => packages.has(id));
    const quoted = (list) => list.map((id) => `"${id}"`).join(', ');
    if (!packages.size) {
      add('android-package', 'fail', 'google-services.json matches the app id', 'google-services.json could not be read as JSON or lists no Android apps.', 'Download a fresh copy from the Firebase console.');
    } else if (!appIds.length) {
      add('android-package', 'warn', 'google-services.json matches the app id', 'Could not read applicationId from android/app/build.gradle, so the match was not checked.', null);
    } else if (matching.length) {
      const others = appIds.filter((id) => !packages.has(id));
      add('android-package', 'pass', 'google-services.json matches the app id',
        appIds.length > 1 ? `Compared the applicationIds ${quoted(appIds)} with google-services.json (${[...packages].join(', ')}): ${quoted(matching)} matched${others.length ? `, ${quoted(others)} did not` : ''}.` : null, null);
    } else {
      const flavored = /applicationIdSuffix/.test(appGradle);
      add('android-package', flavored ? 'warn' : 'fail', 'google-services.json matches the app id',
        `${appIds.length > 1 ? `None of the applicationIds ${quoted(appIds)} is in google-services.json, which` : `applicationId is "${appIds[0]}" but google-services.json`} is for: ${[...packages].join(', ')}.${flavored ? ' The build uses applicationIdSuffix, so a variant may still match.' : ''}`,
        'Add this app id to the Firebase project and download google-services.json again.');
    }
  }

  const pluginId = 'com.google.gms.google-services';
  const artifact = 'com.google.gms:google-services';
  // Version catalog (android/gradle/libs.versions.toml): `google-services = { id = "com.google.gms.google-services", … }`
  // is applied as `alias(libs.plugins.google.services)`.
  const aliases = [...catalog.matchAll(/^\s*([\w-]+)\s*=\s*\{[^}\n]*\bid\s*=\s*["']com\.google\.gms\.google-services["']/gm)]
    .map((m) => `libs.plugins.${m[1].replace(/[-_]/g, '.')}`);
  const usesAlias = (source) => aliases.some((alias) => source.includes(`alias(${alias})`) || source.includes(`alias ${alias}`));
  const applied = appGradle.includes(pluginId) || usesAlias(appGradle);
  // A catalog alias carries its own version, and so does `id("…") version "…"` in the app's plugins block.
  const declared = rootGradle.includes(artifact) || rootGradle.includes(pluginId) || usesAlias(rootGradle)
    || settingsGradle.includes(artifact) || settingsGradle.includes(pluginId)
    || usesAlias(appGradle) || /com\.google\.gms\.google-services["']\s*\)?\s*version\b/.test(appGradle);
  // An alias that looks like this plugin but could not be matched to a catalog entry: not proven either way.
  const unknownAlias = !applied && /alias\s*\(?\s*libs\.plugins\.[\w.]*(google|gms)[\w.]*/i.test(appGradle);
  const pluginOk = applied && declared;
  add('android-plugin', pluginOk ? 'pass' : (unknownAlias ? 'warn' : 'fail'), 'Google services Gradle plugin is applied',
    pluginOk ? null : (unknownAlias
      ? 'android/app/build.gradle applies a version-catalog plugin alias that could not be matched to com.google.gms.google-services in android/gradle/libs.versions.toml, so this was not confirmed.'
      : [!declared && 'not declared in android/build.gradle or android/settings.gradle', !applied && 'not applied in android/app/build.gradle'].filter(Boolean).join('; ')),
    pluginOk ? null : "android/build.gradle → classpath 'com.google.gms:google-services:<version>'\nandroid/app/build.gradle → apply plugin: 'com.google.gms.google-services'");

  const manifest = read(path.join(app, 'src', 'main', 'AndroidManifest.xml'));
  if (manifest !== null) {
    const declaredPermission = manifest.includes('android.permission.POST_NOTIFICATIONS');
    // Notifee's Android library declares POST_NOTIFICATIONS in its own manifest, which Gradle merges into the app.
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    const byNotifee = !declaredPermission && Boolean(deps['@notifee/react-native']);
    add('android-permission', declaredPermission || byNotifee ? 'pass' : 'warn', 'POST_NOTIFICATIONS permission is declared',
      declaredPermission ? null : (byNotifee
        ? 'Declared by @notifee/react-native; Gradle merges it into your app manifest at build time.'
        : 'Not declared in your AndroidManifest.xml. A library may add it at build time; if the permission prompt never appears on Android 13+, this is why.'),
      declaredPermission || byNotifee ? null : '<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />');
  }
}

function checkIos(root, add) {
  const ios = path.join(root, 'ios');
  const plist = findFiles(ios, (name) => name === 'GoogleService-Info.plist');
  add('ios-services', plist.length ? 'pass' : 'fail', 'GoogleService-Info.plist exists',
    plist.length ? null : 'Firebase cannot start on iOS without it.',
    plist.length ? null : 'Firebase console → Project settings → your iOS app → download GoogleService-Info.plist and add it to the Xcode target.');

  const entitlements = findFiles(ios, (name) => name.endsWith('.entitlements'));
  const hasAps = entitlements.some((file) => (read(file) || '').includes('aps-environment'));
  add('ios-capability', hasAps ? 'pass' : 'fail', 'Push Notifications capability is enabled',
    hasAps ? null : 'No .entitlements file contains aps-environment, so APNs will not issue a device token.',
    hasAps ? null : 'Xcode → target → Signing & Capabilities → + Capability → Push Notifications');

  // Test targets have their own Info.plist: AppTests/, AppUITests/ next to App/ (or a folder called Tests / UITests).
  // Only folder names below ios/ count, so a project that lives under ~/Tests, or a target called PushTest, is still read.
  const isTestTarget = (dir, name) => /^(UI)?Tests$/.test(name)
    || (/.(UI)?Tests$/.test(name) && exists(path.join(dir, name.replace(/(UI)?Tests$/, ''))));
  const inTestTarget = (file) => {
    const parts = path.relative(ios, path.dirname(file)).split(path.sep).filter(Boolean);
    return parts.some((name, i) => isTestTarget(path.join(ios, ...parts.slice(0, i)), name));
  };
  const infoPlists = findFiles(ios, (name) => name === 'Info.plist').filter((file) => !inTestTarget(file));
  const hasBackgroundMode = infoPlists.some((file) => /UIBackgroundModes[\s\S]*?remote-notification/.test(read(file) || ''));
  add('ios-background', hasBackgroundMode ? 'pass' : 'warn', 'Remote notifications background mode is on',
    hasBackgroundMode ? null : 'Without it iOS does not wake the app for data-only (silent) messages.',
    hasBackgroundMode ? null : 'Xcode → Signing & Capabilities → Background Modes → Remote notifications');

  const delegates = findFiles(ios, (name) => /^AppDelegate\.(swift|mm|m)$/.test(name));
  // FirebaseApp.configure() / FirebaseApp.configure(options: …) in Swift; [FIRApp configure] / [FIRApp configureWithOptions:…]
  // (or configureWithName:options:) in Objective-C. A commented-out call does not count.
  const CONFIGURE = /\bFirebaseApp\s*\.\s*configure\s*\(|\[\s*FIRApp\s+configure(?:\s*\]|With\w+\s*:)/;
  const configured = delegates.some((file) => CONFIGURE.test(stripNativeComments(read(file) || '')));
  add('ios-configure', configured ? 'pass' : (delegates.length ? 'fail' : 'warn'), 'Firebase is configured in AppDelegate',
    configured ? null : (delegates.length ? 'AppDelegate never calls FirebaseApp.configure().' : 'Could not find AppDelegate to check.'),
    configured ? null : 'Add FirebaseApp.configure() (Swift) or [FIRApp configure]; (Objective-C) at the start of didFinishLaunchingWithOptions.');
}

function checkExpoManaged(root, add, platforms) {
  const raw = read(path.join(root, 'app.json'));
  if (!raw) {
    add('expo', 'warn', 'Expo config is set up for Firebase', 'No android/ or ios/ folder and no static app.json, so native setup could not be checked (dynamic app.config.js is not evaluated).', null);
    return;
  }
  let expo = null;
  try { expo = JSON.parse(raw).expo; } catch { /* handled below */ }
  if (!expo) { add('expo', 'warn', 'Expo config is set up for Firebase', 'app.json has no "expo" section.', null); return; }
  const plugins = (expo.plugins || []).map((p) => (Array.isArray(p) ? p[0] : p));
  const hasPlugin = plugins.includes('@react-native-firebase/app');
  add('expo-plugin', hasPlugin ? 'pass' : 'fail', '@react-native-firebase/app config plugin is listed',
    hasPlugin ? null : 'Without the plugin, prebuild does not wire Firebase into the native projects.',
    hasPlugin ? null : 'app.json → expo.plugins → add "@react-native-firebase/app"');
  const files = { android: 'google-services.json', ios: 'GoogleService-Info.plist' };
  const missing = platforms.filter((p) => !expo[p]?.googleServicesFile);
  const names = platforms.map((p) => (p === 'ios' ? 'iOS' : 'Android')).join(' and ');
  add('expo-services', missing.length ? 'fail' : 'pass', `googleServicesFile is set for ${names}`,
    missing.length ? `Missing for: ${missing.join(', ')}` : null,
    missing.length ? `app.json → ${platforms.map((p) => `expo.${p}.googleServicesFile: "./${files[p]}"`).join(', ')}` : null);
  add('expo-go', 'warn', 'Runs in a development build, not Expo Go', 'Firebase Messaging and Notifee contain native code, which Expo Go does not include.', 'npx expo prebuild, or build a development client with EAS.');
}

/** React Native Firebase settings in firebase.json (under the "react-native" key) that affect push. */
function checkFirebaseJson(root, add) {
  const raw = read(path.join(root, 'firebase.json'));
  if (raw === null) return; // optional file; every setting has a default
  let config;
  try { config = JSON.parse(raw)?.['react-native'] ?? {}; } catch {
    add('firebase-json', 'warn', 'firebase.json is valid JSON', 'React Native Firebase cannot read it, so its settings are ignored.', 'Fix the JSON syntax in firebase.json.');
    return;
  }
  if (config.messaging_ios_auto_register_for_remote_messages === false) {
    add('ios-auto-register', 'pass', 'iOS remote-message registration is handled',
      'Auto-registration is off in firebase.json; setupPush() registers the device with APNs before asking for a token.', null);
  }
  const shown = ['alert', 'banner', 'list'];
  const options = config.messaging_ios_foreground_presentation_options;
  const osShows = Array.isArray(options) && options.some((o) => shown.includes(o));
  add('ios-foreground-presentation', osShows ? 'warn' : 'pass', 'iOS shows each foreground notification once',
    osShows ? 'messaging_ios_foreground_presentation_options makes iOS show its own banner for foreground messages with a notification payload, and setupPush() (showInForeground: true) shows another one.' : null,
    osShows ? 'Remove "alert", "banner" and "list" from messaging_ios_foreground_presentation_options in firebase.json, or pass showInForeground: false to setupPush().' : null);
}

export const PLATFORMS = ['android', 'ios'];

/**
 * Inspect a React Native project folder. Returns { checks, summary } and never throws for a missing file.
 * `options.platform` ('android' or 'ios') limits the native checks to that platform.
 */
export function runDoctor(projectDir, options = {}) {
  const { platform } = options;
  if (platform != null && !PLATFORMS.includes(platform)) throw new Error(`Unknown platform "${platform}". Use android or ios.`);
  const platforms = platform ? [platform] : PLATFORMS;
  const root = path.resolve(projectDir);
  const pkgRaw = read(path.join(root, 'package.json'));
  if (!pkgRaw) throw new Error(`No package.json in ${root}. Run this from your React Native project root, or pass the path.`);
  let pkg;
  try { pkg = JSON.parse(pkgRaw); } catch { throw new Error(`package.json in ${root} is not valid JSON.`); }

  const checks = [];
  const add = (id, status, title, detail, fix) => checks.push({ id, status, title, detail, fix });

  checkJs(root, pkg, add);
  const hasAndroid = exists(path.join(root, 'android'));
  const hasIos = exists(path.join(root, 'ios'));
  if (!hasAndroid && !hasIos) checkExpoManaged(root, add, platforms);
  else {
    if (hasAndroid && platforms.includes('android')) checkAndroid(root, pkg, add);
    if (hasIos && platforms.includes('ios')) { checkIos(root, add); checkFirebaseJson(root, add); }
    if (platform && !(platform === 'android' ? hasAndroid : hasIos)) {
      add('platform', 'warn', `${platform === 'ios' ? 'iOS' : 'Android'} native project was checked`,
        `There is no ${platform}/ folder in this project, so no ${platform === 'ios' ? 'iOS' : 'Android'} checks ran.`, null);
    }
  }

  const count = (status) => checks.filter((c) => c.status === status).length;
  return { root, checks, summary: { passed: count('pass'), failed: count('fail'), warnings: count('warn') } };
}

export function formatReport({ root, checks, summary }) {
  const mark = { pass: '✔', fail: '✖', warn: '!' };
  const lines = [`rn-firebase-notifications-kit doctor · ${root}`, ''];
  for (const check of checks) {
    lines.push(`${mark[check.status]} ${check.title}`);
    if (check.detail) lines.push(`    ${check.detail}`);
    if (check.fix) lines.push(...check.fix.split('\n').map((line, i) => `    ${i === 0 ? 'fix: ' : '     '}${line}`));
  }
  lines.push('', `${summary.passed} passed · ${summary.failed} failed · ${summary.warnings} warning${summary.warnings === 1 ? '' : 's'}`);
  if (summary.failed === 0) lines.push('Files look right. This cannot check your Firebase console or APNs key, so send a test message to confirm.');
  return lines.join('\n');
}
