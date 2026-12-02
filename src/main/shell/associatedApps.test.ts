import { EventEmitter } from 'events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { ChildProcess, spawn } from 'child_process'
import { describe, expect, it, vi } from 'vitest'
import {
  discoverLinuxAssociatedApps,
  expandDesktopExec,
  expandEnvVars,
  findDesktopFileInDir,
  getXdgApplicationDirs,
  openFileWithApp,
  parseDesktopEntry,
  parseGioContentType,
  parseGioMimeOutput,
  parseMimeListFile,
  parseOpenCommand,
  parseRegQueryOutput,
  parseXdgMimeOutput,
  posixPathToFileUrl,
  resolvePosixExecutablePath
} from './associatedApps'

function readSubdirsFromFileMap(files: Record<string, string>): (dirPath: string) => string[] {
  return (dirPath: string) => {
    const prefix = dirPath.endsWith('/') ? dirPath : `${dirPath}/`
    const subdirs = new Set<string>()
    for (const filePath of Object.keys(files)) {
      if (!filePath.startsWith(prefix)) continue
      const rest = filePath.slice(prefix.length)
      const slashIdx = rest.indexOf('/')
      if (slashIdx > 0) {
        subdirs.add(rest.slice(0, slashIdx))
      }
    }
    return Array.from(subdirs)
  }
}

describe('associatedApps helpers (Windows)', () => {
  it('expands Windows environment variables case-insensitively', () => {
    const env = { SystemRoot: 'C:\\Windows', ProgramFiles: 'C:\\Program Files' }
    expect(expandEnvVars('%SYSTEMROOT%\\notepad.exe', env)).toBe('C:\\Windows\\notepad.exe')
    expect(expandEnvVars('"%programfiles%\\App\\app.exe"', env)).toBe('"C:\\Program Files\\App\\app.exe"')
  })

  it('parses quoted and unquoted open command templates', () => {
    const env = { ProgramFiles: 'C:\\Program Files' }
    expect(
      parseOpenCommand('"%ProgramFiles%\\7-Zip\\7zFM.exe" "%1"', 'E:\\test\\a.zip', env)
    ).toEqual({
      exe: 'C:\\Program Files\\7-Zip\\7zFM.exe',
      args: ['E:\\test\\a.zip']
    })

    expect(
      parseOpenCommand('C:\\Tools\\hex.exe --readonly %L', 'E:\\test\\data.bin', env)
    ).toEqual({
      exe: 'C:\\Tools\\hex.exe',
      args: ['--readonly', 'E:\\test\\data.bin']
    })

    // Appends filePath if template has no %1 placeholder
    expect(parseOpenCommand('"C:\\Tools\\viewer.exe"', 'E:\\test\\data.bin', env)).toEqual({
      exe: 'C:\\Tools\\viewer.exe',
      args: ['E:\\test\\data.bin']
    })
  })

  it('parses reg.exe query output rows', () => {
    const sample = [
      '',
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\.zip\\OpenWithList',
      '    a    REG_SZ    7zFM.exe',
      '    b    REG_SZ    explorer.exe',
      '    MRUList    REG_SZ    ab',
      '    (Default)    REG_SZ    C:\\Program Files\\App\\app.exe "%1"',
      ''
    ].join('\r\n')

    expect(parseRegQueryOutput(sample)).toEqual([
      { name: 'a', type: 'REG_SZ', value: '7zFM.exe' },
      { name: 'b', type: 'REG_SZ', value: 'explorer.exe' },
      { name: 'MRUList', type: 'REG_SZ', value: 'ab' },
      { name: '(Default)', type: 'REG_SZ', value: 'C:\\Program Files\\App\\app.exe "%1"' }
    ])
  })
})

describe('associatedApps helpers (Linux XDG)', () => {
  it('parses xdg-mime and gio info MIME type outputs', () => {
    expect(parseXdgMimeOutput('application/pdf\n')).toBe('application/pdf')
    expect(parseXdgMimeOutput('text/plain; charset=utf-8\n')).toBe('text/plain')
    expect(parseXdgMimeOutput('\n  image/svg+xml \n')).toBe('image/svg+xml')
    expect(parseXdgMimeOutput('')).toBeNull()
    expect(parseXdgMimeOutput('not a mime type')).toBeNull()

    const gioInfoSample = [
      'uri: file:///home/user/doc.pdf',
      'local path: /home/user/doc.pdf',
      'attributes:',
      '  standard::content-type: application/pdf'
    ].join('\n')
    expect(parseGioContentType(gioInfoSample)).toBe('application/pdf')
    expect(parseGioContentType('attributes:\n  standard::size: 123\n')).toBeNull()
  })

  it('parses gio mime output into ordered deduplicated .desktop ids', () => {
    const sample = [
      "Default application for 'application/pdf': org.gnome.Evince.desktop",
      'Registered applications:',
      '\torg.gnome.Evince.desktop',
      '\tfirefox.desktop',
      '\tgimp.desktop',
      'Recommended applications:',
      '\torg.gnome.Evince.desktop',
      '\tfirefox.desktop',
      '\tlibreoffice-draw.desktop'
    ].join('\n')

    expect(parseGioMimeOutput(sample)).toEqual([
      'org.gnome.Evince.desktop',
      'firefox.desktop',
      'gimp.desktop',
      'libreoffice-draw.desktop'
    ])

    expect(parseGioMimeOutput("No default applications for 'application/x-unknown'\n")).toEqual([])

    // Localized output (e.g., Russian) still extracts desktop ids cleanly
    const localized = [
      'Стандартное приложение для «image/png»: org.gnome.Loupe.desktop',
      'Зарегистрированные приложения:',
      '\torg.gnome.Loupe.desktop',
      '\tgimp.desktop',
      '\t../../traversal.desktop'
    ].join('\n')
    expect(parseGioMimeOutput(localized)).toEqual(['org.gnome.Loupe.desktop', 'gimp.desktop'])
  })

  it('parses mimeapps.list and mimeinfo.cache sections for a MIME type', () => {
    const mimeapps = [
      '# User preferences',
      '[Default Applications]',
      'application/pdf=org.gnome.Evince.desktop;firefox.desktop;',
      'image/png=eog.desktop;',
      '',
      '[Added Associations]',
      'application/pdf=gimp.desktop;inkscape.desktop;',
      '',
      '[Removed Associations]',
      'application/pdf=old-reader.desktop;'
    ].join('\n')

    expect(parseMimeListFile(mimeapps, 'application/pdf')).toEqual({
      defaults: ['org.gnome.Evince.desktop', 'firefox.desktop'],
      added: ['gimp.desktop', 'inkscape.desktop'],
      removed: ['old-reader.desktop']
    })

    const cache = [
      '[MIME Cache]',
      'application/pdf=org.gnome.Evince.desktop;libreoffice-draw.desktop;;',
      'text/plain=org.gnome.TextEditor.desktop;'
    ].join('\n')

    expect(parseMimeListFile(cache, 'APPLICATION/PDF')).toEqual({
      defaults: [],
      added: ['org.gnome.Evince.desktop', 'libreoffice-draw.desktop'],
      removed: []
    })
  })

  it('computes ordered deduplicated XDG application directories', () => {
    expect(
      getXdgApplicationDirs(
        {
          XDG_DATA_HOME: '/home/alice/.custom-data/',
          XDG_DATA_DIRS: '/var/lib/flatpak/exports/share:/usr/share/'
        },
        '/home/alice'
      )
    ).toEqual([
      '/home/alice/.custom-data/applications',
      '/home/alice/.local/share/applications',
      '/var/lib/flatpak/exports/share/applications',
      '/usr/share/applications',
      '/usr/local/share/applications'
    ])

    // Deduplicates when XDG_DATA_HOME matches ~/.local/share
    expect(
      getXdgApplicationDirs({ XDG_DATA_HOME: '/home/alice/.local/share' }, '/home/alice')
    ).toEqual([
      '/home/alice/.local/share/applications',
      '/usr/local/share/applications',
      '/usr/share/applications'
    ])
  })

  it('parses [Desktop Entry] sections while ignoring comments, localized keys, and other sections', () => {
    const desktopFile = [
      '# FreeDesktop entry for GIMP',
      '[Desktop Entry]',
      'Type=Application',
      'Name=GIMP Image Editor',
      'Name[de]=GIMP Bildbearbeitung',
      'Name[ru]=Редактор изображений GIMP',
      'Exec=env GTK_THEME=Adwaita gimp-2.10 %U',
      'TryExec=gimp-2.10',
      'Icon=gimp',
      'Terminal=false',
      'NoDisplay=false',
      'Hidden=false',
      '',
      '[Desktop Action new-window]',
      'Name=New Window',
      'Exec=gimp-2.10 --new-window'
    ].join('\n')

    expect(parseDesktopEntry(desktopFile)).toEqual({
      type: 'Application',
      name: 'GIMP Image Editor',
      exec: 'env GTK_THEME=Adwaita gimp-2.10 %U',
      tryExec: 'gimp-2.10',
      icon: 'gimp',
      noDisplay: false,
      hidden: false,
      terminal: false
    })

    const noDisplayEntry = parseDesktopEntry(
      ['[Desktop Entry]', 'Name=Internal Helper', 'Exec=/usr/lib/helper %f', 'NoDisplay=true'].join(
        '\n'
      )
    )
    expect(noDisplayEntry).toMatchObject({
      name: 'Internal Helper',
      exec: '/usr/lib/helper %f',
      noDisplay: true,
      hidden: false,
      terminal: false
    })

    // Minimal Hidden=true user override stub
    expect(parseDesktopEntry('[Desktop Entry]\nHidden=true\n')).toMatchObject({
      hidden: true
    })

    // Non-Application entries and missing [Desktop Entry] return null
    expect(
      parseDesktopEntry('[Desktop Entry]\nType=Link\nName=Docs\nURL=https://example.com\n')
    ).toBeNull()
    expect(parseDesktopEntry('[Other Section]\nName=Foo\nExec=foo\n')).toBeNull()
    expect(parseDesktopEntry('[Desktop Entry]\nName=Missing Exec\n')).toBeNull()

    // Spec desktop string escapes (\s, \t, \\) inside Exec
    const escapedExec = parseDesktopEntry(
      [
        '[Desktop Entry]',
        'Name=Quoted\\sApp',
        'Exec=/usr/bin/app --msg="hello \\\\"world\\\\"" --sep="\\\\\\\\" "My\\sDocs" %f'
      ].join('\n')
    )
    expect(escapedExec?.name).toBe('Quoted App')
    expect(expandDesktopExec(escapedExec!.exec, '/tmp/a.txt')).toEqual({
      exe: '/usr/bin/app',
      args: ['--msg=hello "world"', '--sep=\\', 'My Docs', '/tmp/a.txt']
    })

    // Unescaped \s in quoted Exec argument and %% in executable token
    const spaceAndPercent = parseDesktopEntry(
      ['[Desktop Entry]', 'Name=Percent Viewer', 'Exec=viewer%%pro "My\\sDocs" %f'].join('\n')
    )
    expect(expandDesktopExec(spaceAndPercent!.exec, '/tmp/doc.pdf')).toEqual({
      exe: 'viewer%pro',
      args: ['My Docs', '/tmp/doc.pdf']
    })
  })

  it('expands FreeDesktop Exec templates (%f, %F, %u, %U, quoting, stripping, fallback append)', () => {
    const pathWithSpaces = '/home/alice/My Docs/report #1.pdf'
    expect(posixPathToFileUrl(pathWithSpaces)).toBe(
      'file:///home/alice/My%20Docs/report%20%231.pdf'
    )

    // %f and %F
    expect(expandDesktopExec('evince %f', pathWithSpaces)).toEqual({
      exe: 'evince',
      args: [pathWithSpaces]
    })
    expect(expandDesktopExec('/usr/bin/code --reuse-window %F', pathWithSpaces)).toEqual({
      exe: '/usr/bin/code',
      args: ['--reuse-window', pathWithSpaces]
    })

    // %u and %U
    expect(expandDesktopExec('firefox %u', pathWithSpaces)).toEqual({
      exe: 'firefox',
      args: ['file:///home/alice/My%20Docs/report%20%231.pdf']
    })
    expect(
      expandDesktopExec(
        '/usr/bin/flatpak run --file-forwarding org.gimp.GIMP @@u %U @@',
        pathWithSpaces
      )
    ).toEqual({
      exe: '/usr/bin/flatpak',
      args: [
        'run',
        '--file-forwarding',
        'org.gimp.GIMP',
        '@@u',
        'file:///home/alice/My%20Docs/report%20%231.pdf',
        '@@'
      ]
    })

    // Quoted executable/args + stripping %i, %c, %k + %% unescaping
    expect(
      expandDesktopExec(
        '"/opt/My App/viewer" --title "Doc \\"View\\"" %i %c %k --zoom 100%% --lit %%f %f',
        '/tmp/a.pdf'
      )
    ).toEqual({
      exe: '/opt/My App/viewer',
      args: ['--title', 'Doc "View"', '--zoom', '100%', '--lit', '%f', '/tmp/a.pdf']
    })

    // Embedded field code inside an argument
    expect(expandDesktopExec('/usr/bin/viewer --file=%f', '/tmp/doc.pdf')).toEqual({
      exe: '/usr/bin/viewer',
      args: ['--file=/tmp/doc.pdf']
    })

    // %% unescaping in executable token (both unquoted and quoted)
    expect(expandDesktopExec('viewer%%pro %f', '/tmp/a.pdf')).toEqual({
      exe: 'viewer%pro',
      args: ['/tmp/a.pdf']
    })
    expect(expandDesktopExec('"/opt/My App/viewer%%pro" %f', '/tmp/a.pdf')).toEqual({
      exe: '/opt/My App/viewer%pro',
      args: ['/tmp/a.pdf']
    })

    // Appends filePath when no placeholder is present
    expect(expandDesktopExec('/usr/bin/feh --scale-down', '/tmp/photo.png')).toEqual({
      exe: '/usr/bin/feh',
      args: ['--scale-down', '/tmp/photo.png']
    })

    // Empty template returns null
    expect(expandDesktopExec('   ', '/tmp/a.txt')).toBeNull()
  })

  it('resolves deeply nested and hyphenated desktop IDs against real directories using the XDG path-to-ID rule', () => {
    const root = mkdtempSync(join(tmpdir(), 'aide-xdg-id-'))
    try {
      // 1-level hyphenated subdir
      const vendorDir = join(root, 'vendor-tools')
      mkdirSync(vendorDir, { recursive: true })
      const vendorDesktop = join(vendorDir, 'viewer.desktop')
      writeFileSync(vendorDesktop, '[Desktop Entry]\nName=Vendor\nExec=viewer %f\n')

      // 3-level nested path with 10 hyphens (beyond any 8-hyphen cutoff)
      const deepDir = join(root, 'org.acme-tool-suite', 'render-pdf', 'desktop-app')
      mkdirSync(deepDir, { recursive: true })
      const deepDesktop = join(deepDir, 'org.vendor.Pdf-viewer-v2-pro.desktop')
      writeFileSync(deepDesktop, '[Desktop Entry]\nName=Acme PDF\nExec=acme-pdf %f\n')

      // 3-level nested path with 16 hyphens
      const ultraDeepDir = join(root, 'a-b-c-d', 'e-f-g-h', 'i-j-k-l')
      mkdirSync(ultraDeepDir, { recursive: true })
      const ultraDeepDesktop = join(ultraDeepDir, 'm-n-o-p-q.desktop')
      writeFileSync(ultraDeepDesktop, '[Desktop Entry]\nName=Ultra\nExec=ultra %f\n')

      // Backtracking case: empty prefix dir 'org/' alongside 'org-acme/app.desktop'
      mkdirSync(join(root, 'org'), { recursive: true })
      mkdirSync(join(root, 'org-acme'), { recursive: true })
      const backtrackDesktop = join(root, 'org-acme', 'app.desktop')
      writeFileSync(backtrackDesktop, '[Desktop Entry]\nName=Acme\nExec=acme %f\n')

      expect(findDesktopFileInDir(root, 'vendor-tools-viewer.desktop')).toBe(vendorDesktop)
      expect(
        findDesktopFileInDir(
          root,
          'org.acme-tool-suite-render-pdf-desktop-app-org.vendor.Pdf-viewer-v2-pro.desktop'
        )
      ).toBe(deepDesktop)
      expect(findDesktopFileInDir(root, 'a-b-c-d-e-f-g-h-i-j-k-l-m-n-o-p-q.desktop')).toBe(
        ultraDeepDesktop
      )
      expect(findDesktopFileInDir(root, 'org-acme-app.desktop')).toBe(backtrackDesktop)
      expect(findDesktopFileInDir(root, 'missing-app.desktop')).toBeNull()
      expect(findDesktopFileInDir(root, '../../evil.desktop')).toBeNull()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('resolves POSIX executables from explicit paths, PATH, and ~/.local/bin', () => {
    const existing = new Set(['/usr/bin/evince', '/home/alice/.local/bin/my-viewer'])
    const isExecutable = (p: string): boolean => existing.has(p)

    expect(
      resolvePosixExecutablePath('/usr/bin/evince', {
        pathVar: '/usr/bin',
        homeDir: '/home/alice',
        pathDelimiter: ':',
        isExecutable
      })
    ).toBe('/usr/bin/evince')

    expect(
      resolvePosixExecutablePath('my-viewer', {
        pathVar: '/usr/bin',
        homeDir: '/home/alice',
        pathDelimiter: ':',
        isExecutable
      })
    ).toBe('/home/alice/.local/bin/my-viewer')

    expect(
      resolvePosixExecutablePath('missing-app', {
        pathVar: '/usr/bin',
        homeDir: '/home/alice',
        pathDelimiter: ':',
        isExecutable
      })
    ).toBeNull()
  })

  it('discovers deduplicated Linux apps, respects overrides/NoDisplay/Hidden/Terminal, and launches detached', async () => {
    const files: Record<string, string> = {
      '/home/alice/.config/mimeapps.list': [
        '[Default Applications]',
        'application/pdf=org.gnome.Evince.desktop;',
        '[Removed Associations]',
        'application/pdf=removed-viewer.desktop;'
      ].join('\n'),
      '/usr/share/applications/mimeinfo.cache': [
        '[MIME Cache]',
        'application/pdf=evince-alias.desktop;removed-viewer.desktop;kde4-okular.desktop;flatpak-gimp.desktop;flatpak-inkscape.desktop;hidden-app.desktop;nodisplay-app.desktop;terminal-app.desktop;missing-bin.desktop;missing-tryexec.desktop;'
      ].join('\n'),
      '/usr/share/applications/org.gnome.Evince.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Document Viewer',
        'Exec=evince %i %c %k %U'
      ].join('\n'),
      // Duplicate alias pointing to the same command as org.gnome.Evince.desktop
      '/usr/share/applications/evince-alias.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Evince Legacy',
        'Exec=/usr/bin/evince %U'
      ].join('\n'),
      // Subdirectory desktop file (kde4-okular.desktop -> kde4/okular.desktop)
      '/usr/share/applications/kde4/okular.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Okular',
        'Exec=okular %U'
      ].join('\n'),
      // Two distinct apps sharing /usr/bin/flatpak — both must be kept
      '/usr/share/applications/flatpak-gimp.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=GIMP (Flatpak)',
        'Exec=/usr/bin/flatpak run org.gimp.GIMP %U'
      ].join('\n'),
      '/usr/share/applications/flatpak-inkscape.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Inkscape (Flatpak)',
        'Exec=/usr/bin/flatpak run org.inkscape.Inkscape %U'
      ].join('\n'),
      // User override hiding a system desktop entry
      '/home/alice/.local/share/applications/hidden-app.desktop':
        '[Desktop Entry]\nHidden=true\n',
      '/usr/share/applications/hidden-app.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=System Hidden App',
        'Exec=/usr/bin/evince --alt %f'
      ].join('\n'),
      '/usr/share/applications/nodisplay-app.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=NoDisplay App',
        'Exec=/usr/bin/evince --nodisplay %f',
        'NoDisplay=true'
      ].join('\n'),
      '/usr/share/applications/terminal-app.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Terminal PDF',
        'Exec=/usr/bin/evince --tty %f',
        'Terminal=true'
      ].join('\n'),
      '/usr/share/applications/removed-viewer.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Removed Viewer',
        'Exec=/usr/bin/evince --removed %f'
      ].join('\n'),
      '/usr/share/applications/missing-bin.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Uninstalled App',
        'Exec=/usr/bin/does-not-exist %f'
      ].join('\n'),
      '/usr/share/applications/missing-tryexec.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Missing TryExec App',
        'TryExec=missing-helper',
        'Exec=/usr/bin/evince --tryexec %f'
      ].join('\n')
    }

    const bins: Record<string, string> = {
      evince: '/usr/bin/evince',
      '/usr/bin/evince': '/usr/bin/evince',
      okular: '/usr/bin/okular',
      '/usr/bin/flatpak': '/usr/bin/flatpak'
    }

    const apps = await discoverLinuxAssociatedApps('/home/alice/my doc.pdf', {
      env: { PATH: '/usr/bin' },
      homeDir: '/home/alice',
      execCommand: async (cmd, args) => {
        if (cmd === 'xdg-mime' && args[0] === 'query' && args[1] === 'filetype') {
          return '' // trigger gio info fallback
        }
        if (cmd === 'gio' && args[0] === 'info') {
          return 'attributes:\n  standard::content-type: application/pdf\n'
        }
        if (cmd === 'gio' && args[0] === 'mime') {
          return [
            "Default application for 'application/pdf': org.gnome.Evince.desktop",
            'Registered applications:',
            '\torg.gnome.Evince.desktop',
            '\tkde4-okular.desktop'
          ].join('\n')
        }
        return ''
      },
      fileExists: (p) => Object.prototype.hasOwnProperty.call(files, p),
      readTextFile: (p) => files[p] ?? null,
      readSubdirs: readSubdirsFromFileMap(files),
      resolveExecutable: (exe) => bins[exe] ?? null
    })

    expect(apps.map((a) => ({ name: a.name, exePath: a.exePath }))).toEqual([
      { name: 'Document Viewer', exePath: '/usr/bin/evince' },
      { name: 'Okular', exePath: '/usr/bin/okular' },
      { name: 'GIMP (Flatpak)', exePath: '/usr/bin/flatpak' },
      { name: 'Inkscape (Flatpak)', exePath: '/usr/bin/flatpak' }
    ])

    // Launch the discovered Linux app via openFileWithApp and verify spawn/error event handling
    const spawnChild = Object.assign(new EventEmitter(), { unref: vi.fn() }) as unknown as ChildProcess
    const spawnSuccessMock = vi.fn(() => spawnChild) as unknown as typeof spawn

    let spawnSettled = false
    const launchPromise = openFileWithApp('/home/alice/my doc.pdf', apps[0].id, {
      spawnFn: spawnSuccessMock,
      resolvePosixExecutable: (exe) => bins[exe] ?? null
    }).then((result) => {
      spawnSettled = true
      return result
    })

    // Must not resolve before the child emits 'spawn' or 'error'
    await Promise.resolve()
    expect(spawnSettled).toBe(false)
    expect(spawnChild.unref).not.toHaveBeenCalled()

    spawnChild.emit('spawn')
    await expect(launchPromise).resolves.toEqual({ ok: true })
    expect(spawnSuccessMock).toHaveBeenCalledWith(
      '/usr/bin/evince',
      ['file:///home/alice/my%20doc.pdf'],
      { detached: true, stdio: 'ignore' }
    )
    expect(spawnChild.unref).toHaveBeenCalledTimes(1)
    expect(spawnChild.listenerCount('error')).toBeGreaterThan(0)

    // Asynchronous spawn error (e.g., missing shebang interpreter) reports failure
    const failChild = Object.assign(new EventEmitter(), { unref: vi.fn() }) as unknown as ChildProcess
    const spawnFailMock = vi.fn(() => failChild) as unknown as typeof spawn
    const failPromise = openFileWithApp('/home/alice/my doc.pdf', apps[0].id, {
      spawnFn: spawnFailMock,
      resolvePosixExecutable: (exe) => bins[exe] ?? null
    })
    failChild.emit('error', new Error('spawn ENOENT'))
    await expect(failPromise).resolves.toEqual({ ok: false, error: 'spawn ENOENT' })
    expect(failChild.unref).not.toHaveBeenCalled()

    // Missing executable returns an error
    await expect(
      openFileWithApp('/home/alice/my doc.pdf', apps[0].id, {
        spawnFn: spawnSuccessMock,
        resolvePosixExecutable: () => null
      })
    ).resolves.toEqual({ ok: false, error: 'Application executable not found' })

    // Unknown appId returns an error
    await expect(openFileWithApp('/home/alice/my doc.pdf', 'nonexistent-id')).resolves.toEqual({
      ok: false,
      error: 'Application entry is no longer available'
    })
  })

  it('resolves hyphenated nested .desktop subdirectories returned by gio mime', async () => {
    const files: Record<string, string> = {
      '/usr/share/applications/vendor-tools/viewer.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Vendor Viewer',
        'Exec=/usr/bin/vendor-viewer %f'
      ].join('\n')
    }

    const apps = await discoverLinuxAssociatedApps('/home/alice/file.pdf', {
      env: { PATH: '/usr/bin' },
      homeDir: '/home/alice',
      execCommand: async (cmd, args) => {
        if (cmd === 'xdg-mime' && args[0] === 'query' && args[1] === 'filetype') {
          return 'application/pdf\n'
        }
        if (cmd === 'gio' && args[0] === 'mime') {
          return "Default application for 'application/pdf': vendor-tools-viewer.desktop\n"
        }
        return ''
      },
      fileExists: (p) => Object.prototype.hasOwnProperty.call(files, p),
      readTextFile: (p) => files[p] ?? null,
      readSubdirs: readSubdirsFromFileMap(files),
      resolveExecutable: (exe) => (exe === '/usr/bin/vendor-viewer' ? '/usr/bin/vendor-viewer' : null)
    })

    expect(apps.map((a) => ({ name: a.name, exePath: a.exePath }))).toEqual([
      { name: 'Vendor Viewer', exePath: '/usr/bin/vendor-viewer' }
    ])
  })

  it('discovers deeply nested >8-hyphen desktop entries on a real filesystem', async () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'aide-xdg-deep-'))
    try {
      const dataHome = join(tmpRoot, 'data')
      const configHome = join(tmpRoot, 'config')
      const deepDir = join(
        dataHome,
        'applications',
        'org.acme-tool-suite',
        'render-pdf',
        'desktop-app'
      )
      mkdirSync(deepDir, { recursive: true })
      mkdirSync(configHome, { recursive: true })
      writeFileSync(
        join(deepDir, 'org.vendor.Pdf-viewer-v2-pro.desktop'),
        [
          '[Desktop Entry]',
          'Type=Application',
          'Name=Acme PDF Pro',
          'Exec=/usr/bin/acme-pdf-pro %f'
        ].join('\n')
      )

      const desktopId =
        'org.acme-tool-suite-render-pdf-desktop-app-org.vendor.Pdf-viewer-v2-pro.desktop'
      const apps = await discoverLinuxAssociatedApps('/home/alice/spec.pdf', {
        env: { XDG_DATA_HOME: dataHome, XDG_CONFIG_HOME: configHome, PATH: '/usr/bin' },
        homeDir: tmpRoot,
        execCommand: async (cmd, args) => {
          if (cmd === 'xdg-mime' && args[0] === 'query' && args[1] === 'filetype') {
            return 'application/pdf\n'
          }
          if (cmd === 'gio' && args[0] === 'mime') {
            return `Default application for 'application/pdf': ${desktopId}\n`
          }
          return ''
        },
        resolveExecutable: (exe) =>
          exe === '/usr/bin/acme-pdf-pro' ? '/usr/bin/acme-pdf-pro' : null
      })

      expect(apps.map((a) => ({ name: a.name, exePath: a.exePath }))).toEqual([
        { name: 'Acme PDF Pro', exePath: '/usr/bin/acme-pdf-pro' }
      ])
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true })
    }
  })

  it('does not let a lower-priority mimeinfo.cache reintroduce a MIME type overridden by a higher-priority desktop entry', async () => {
    const files: Record<string, string> = {
      // User-local viewer.desktop overrides /usr/share/applications/viewer.desktop and only handles PNG
      '/home/alice/.local/share/applications/viewer.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=User Image-Only Viewer',
        'Exec=/usr/bin/viewer %f',
        'MimeType=image/png;'
      ].join('\n'),
      '/home/alice/.local/share/applications/mimeinfo.cache': [
        '[MIME Cache]',
        'image/png=viewer.desktop;'
      ].join('\n'),
      // System viewer.desktop and its cache still advertise application/pdf
      '/usr/share/applications/viewer.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=System PDF and Image Viewer',
        'Exec=/usr/bin/viewer %f',
        'MimeType=application/pdf;image/png;'
      ].join('\n'),
      '/usr/share/applications/okular.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Okular',
        'Exec=/usr/bin/okular %f',
        'MimeType=application/pdf;'
      ].join('\n'),
      '/usr/share/applications/mimeinfo.cache': [
        '[MIME Cache]',
        'application/pdf=viewer.desktop;okular.desktop;',
        'image/png=viewer.desktop;'
      ].join('\n')
    }

    const bins: Record<string, string> = {
      '/usr/bin/viewer': '/usr/bin/viewer',
      '/usr/bin/okular': '/usr/bin/okular'
    }

    const makeDeps = (mime: string) => ({
      env: { PATH: '/usr/bin' },
      homeDir: '/home/alice',
      execCommand: async (cmd: string, args: string[]) => {
        if (cmd === 'xdg-mime' && args[0] === 'query' && args[1] === 'filetype') {
          return `${mime}\n`
        }
        return '' // exercise mimeinfo.cache fallback
      },
      fileExists: (p: string) => Object.prototype.hasOwnProperty.call(files, p),
      readTextFile: (p: string) => files[p] ?? null,
      readSubdirs: readSubdirsFromFileMap(files),
      resolveExecutable: (exe: string) => bins[exe] ?? null
    })

    // PDF lookup must NOT return viewer.desktop (owned by user-local dir, which does not advertise PDF)
    const pdfApps = await discoverLinuxAssociatedApps('/home/alice/doc.pdf', makeDeps('application/pdf'))
    expect(pdfApps.map((a) => ({ name: a.name, exePath: a.exePath }))).toEqual([
      { name: 'Okular', exePath: '/usr/bin/okular' }
    ])

    // PNG lookup returns the user-local viewer.desktop from the user-local cache
    const pngApps = await discoverLinuxAssociatedApps('/home/alice/pic.png', makeDeps('image/png'))
    expect(pngApps.map((a) => ({ name: a.name, exePath: a.exePath }))).toEqual([
      { name: 'User Image-Only Viewer', exePath: '/usr/bin/viewer' }
    ])
  })

  it('does not let a lower-priority mimeapps.list [Added Associations] bind a shadowed user-local desktop entry, while ~/.config/mimeapps.list still can', async () => {
    const baseFiles: Record<string, string> = {
      // User-local viewer.desktop overrides /usr/share/applications/viewer.desktop and only handles PNG
      '/home/alice/.local/share/applications/viewer.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=User Image-Only Viewer',
        'Exec=/usr/bin/viewer %f',
        'MimeType=image/png;'
      ].join('\n'),
      // System viewer.desktop and system mimeapps.list [Added Associations] advertise application/pdf
      '/usr/share/applications/viewer.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=System PDF and Image Viewer',
        'Exec=/usr/bin/viewer %f',
        'MimeType=application/pdf;image/png;'
      ].join('\n'),
      '/usr/share/applications/okular.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Okular',
        'Exec=/usr/bin/okular %f'
      ].join('\n'),
      '/usr/share/applications/mimeapps.list': [
        '[Added Associations]',
        'application/pdf=viewer.desktop;okular.desktop;'
      ].join('\n')
    }

    const bins: Record<string, string> = {
      '/usr/bin/viewer': '/usr/bin/viewer',
      '/usr/bin/okular': '/usr/bin/okular'
    }

    const runDiscovery = (files: Record<string, string>) =>
      discoverLinuxAssociatedApps('/home/alice/doc.pdf', {
        env: { PATH: '/usr/bin' },
        homeDir: '/home/alice',
        execCommand: async (cmd, args) => {
          if (cmd === 'xdg-mime' && args[0] === 'query' && args[1] === 'filetype') {
            return 'application/pdf\n'
          }
          return ''
        },
        fileExists: (p) => Object.prototype.hasOwnProperty.call(files, p),
        readTextFile: (p) => files[p] ?? null,
        readSubdirs: readSubdirsFromFileMap(files),
        resolveExecutable: (exe) => bins[exe] ?? null
      })

    // System /usr/share/applications/mimeapps.list must NOT add user-shadowed viewer.desktop,
    // while still adding system-owned okular.desktop
    const withoutConfig = await runDiscovery(baseFiles)
    expect(withoutConfig.map((a) => ({ name: a.name, exePath: a.exePath }))).toEqual([
      { name: 'Okular', exePath: '/usr/bin/okular' }
    ])

    // Highest-precedence ~/.config/mimeapps.list CAN explicitly add any valid desktop ID (user-local or system)
    const withUserConfig = await runDiscovery({
      ...baseFiles,
      '/home/alice/.config/mimeapps.list': [
        '[Added Associations]',
        'application/pdf=viewer.desktop;'
      ].join('\n')
    })
    expect(withUserConfig.map((a) => ({ name: a.name, exePath: a.exePath }))).toEqual([
      { name: 'User Image-Only Viewer', exePath: '/usr/bin/viewer' },
      { name: 'Okular', exePath: '/usr/bin/okular' }
    ])
  })

  it('validates [Default Applications] against effective MIME associations so a shadowed system default does not add an image-only user override', async () => {
    const baseFiles: Record<string, string> = {
      // User-local viewer.desktop overrides /usr/share/applications/viewer.desktop and only handles PNG
      '/home/alice/.local/share/applications/viewer.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=User Image-Only Viewer',
        'Exec=/usr/bin/viewer %f',
        'MimeType=image/png;'
      ].join('\n'),
      // System viewer.desktop, system default, and system cache advertise application/pdf
      '/usr/share/applications/viewer.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=System PDF and Image Viewer',
        'Exec=/usr/bin/viewer %f',
        'MimeType=application/pdf;image/png;'
      ].join('\n'),
      '/usr/share/applications/okular.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Okular',
        'Exec=/usr/bin/okular %f',
        'MimeType=application/pdf;'
      ].join('\n'),
      '/usr/share/applications/mimeapps.list': [
        '[Default Applications]',
        'application/pdf=viewer.desktop;'
      ].join('\n'),
      '/usr/share/applications/mimeinfo.cache': [
        '[MIME Cache]',
        'application/pdf=viewer.desktop;okular.desktop;'
      ].join('\n')
    }

    const bins: Record<string, string> = {
      '/usr/bin/viewer': '/usr/bin/viewer',
      '/usr/bin/okular': '/usr/bin/okular'
    }

    const runWithGio = (files: Record<string, string>, gioMimeOut: string) =>
      discoverLinuxAssociatedApps('/home/alice/doc.pdf', {
        env: { PATH: '/usr/bin' },
        homeDir: '/home/alice',
        execCommand: async (cmd, args) => {
          if (cmd === 'xdg-mime' && args[0] === 'query' && args[1] === 'filetype') {
            return 'application/pdf\n'
          }
          if (cmd === 'gio' && args[0] === 'mime') {
            return gioMimeOut
          }
          return ''
        },
        fileExists: (p) => Object.prototype.hasOwnProperty.call(files, p),
        readTextFile: (p) => files[p] ?? null,
        readSubdirs: readSubdirsFromFileMap(files),
        resolveExecutable: (exe) => bins[exe] ?? null
      })

    // Even when gio mime returns only Okular, system [Default Applications] must NOT add shadowed image-only viewer.desktop
    const withGio = await runWithGio(
      baseFiles,
      "Default application for 'application/pdf': okular.desktop\nRegistered applications:\n\tokular.desktop\n"
    )
    expect(withGio.map((a) => ({ name: a.name, exePath: a.exePath }))).toEqual([
      { name: 'Okular', exePath: '/usr/bin/okular' }
    ])

    // Without gio mime, fallback still rejects the shadowed system default and returns only Okular
    const withoutGio = await runWithGio(baseFiles, '')
    expect(withoutGio.map((a) => ({ name: a.name, exePath: a.exePath }))).toEqual([
      { name: 'Okular', exePath: '/usr/bin/okular' }
    ])

    // When the user-local override DOES declare application/pdf, the default is valid and prioritized first
    const validUserOverride = await runWithGio(
      {
        ...baseFiles,
        '/home/alice/.local/share/applications/viewer.desktop': [
          '[Desktop Entry]',
          'Type=Application',
          'Name=User PDF Viewer',
          'Exec=/usr/bin/viewer %f',
          'MimeType=application/pdf;image/png;'
        ].join('\n')
      },
      ''
    )
    expect(validUserOverride.map((a) => ({ name: a.name, exePath: a.exePath }))).toEqual([
      { name: 'User PDF Viewer', exePath: '/usr/bin/viewer' },
      { name: 'Okular', exePath: '/usr/bin/okular' }
    ])
  })

  it('respects XDG directory precedence so system removals do not suppress higher-priority user handlers', async () => {
    const files: Record<string, string> = {
      // User-local cache declares user-handler.desktop
      '/home/alice/.local/share/applications/mimeinfo.cache': [
        '[MIME Cache]',
        'application/pdf=user-handler.desktop;'
      ].join('\n'),
      '/home/alice/.local/share/applications/user-handler.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=User Local Handler',
        'Exec=/usr/bin/user-handler %f'
      ].join('\n'),
      // Lower-priority system mimeapps.list removes both user-handler.desktop and sys-removed.desktop
      '/usr/share/applications/mimeapps.list': [
        '[Removed Associations]',
        'application/pdf=user-handler.desktop;sys-removed.desktop;'
      ].join('\n'),
      '/usr/share/applications/mimeinfo.cache': [
        '[MIME Cache]',
        'application/pdf=user-handler.desktop;sys-removed.desktop;sys-viewer.desktop;'
      ].join('\n'),
      '/usr/share/applications/sys-removed.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=System Removed',
        'Exec=/usr/bin/sys-removed %f'
      ].join('\n'),
      '/usr/share/applications/sys-viewer.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=System Viewer',
        'Exec=/usr/bin/sys-viewer %f'
      ].join('\n')
    }

    const bins: Record<string, string> = {
      '/usr/bin/user-handler': '/usr/bin/user-handler',
      '/usr/bin/sys-removed': '/usr/bin/sys-removed',
      '/usr/bin/sys-viewer': '/usr/bin/sys-viewer'
    }

    const apps = await discoverLinuxAssociatedApps('/home/alice/report.pdf', {
      env: { PATH: '/usr/bin' },
      homeDir: '/home/alice',
      execCommand: async (cmd, args) => {
        if (cmd === 'xdg-mime' && args[0] === 'query' && args[1] === 'filetype') {
          return 'application/pdf\n'
        }
        return '' // gio mime unavailable -> rely on XDG mimeapps.list + mimeinfo.cache precedence
      },
      fileExists: (p) => Object.prototype.hasOwnProperty.call(files, p),
      readTextFile: (p) => files[p] ?? null,
      readSubdirs: readSubdirsFromFileMap(files),
      resolveExecutable: (exe) => bins[exe] ?? null
    })

    // User-local handler survives system removal; same-level system removal suppresses sys-removed
    expect(apps.map((a) => ({ name: a.name, exePath: a.exePath }))).toEqual([
      { name: 'User Local Handler', exePath: '/usr/bin/user-handler' },
      { name: 'System Viewer', exePath: '/usr/bin/sys-viewer' }
    ])
  })

  it('uses xdg-mime primary filetype and xdg-mime default fallback when gio mime is unavailable', async () => {
    const files: Record<string, string> = {
      '/home/alice/.local/share/applications/org.gnome.Loupe.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Custom Image Viewer',
        'Exec=/usr/bin/loupe %f'
      ].join('\n'),
      '/usr/share/applications/org.gnome.Loupe.desktop': [
        '[Desktop Entry]',
        'Type=Application',
        'Name=System Loupe',
        'Exec=/usr/bin/loupe --system %f'
      ].join('\n')
    }

    const apps = await discoverLinuxAssociatedApps('/home/alice/pic.png', {
      env: { PATH: '/usr/bin' },
      homeDir: '/home/alice',
      execCommand: async (cmd, args) => {
        if (cmd === 'xdg-mime' && args[0] === 'query' && args[1] === 'filetype') {
          return 'image/png; charset=binary\n'
        }
        if (cmd === 'gio' && args[0] === 'mime') {
          return '' // simulate missing gio
        }
        if (cmd === 'xdg-mime' && args[0] === 'query' && args[1] === 'default') {
          return 'org.gnome.Loupe.desktop\n'
        }
        return ''
      },
      fileExists: (p) => Object.prototype.hasOwnProperty.call(files, p),
      readTextFile: (p) => files[p] ?? null,
      readSubdirs: readSubdirsFromFileMap(files),
      resolveExecutable: (exe) => (exe === '/usr/bin/loupe' ? '/usr/bin/loupe' : null)
    })

    // User-local .desktop override wins over /usr/share/applications
    expect(apps.map((a) => ({ name: a.name, exePath: a.exePath }))).toEqual([
      { name: 'Custom Image Viewer', exePath: '/usr/bin/loupe' }
    ])
  })
})
