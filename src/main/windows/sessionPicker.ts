import { BrowserWindow, shell } from 'electron'
import { join } from 'path'
import { is } from '@electron-toolkit/utils'
import { rendererDevUrl } from '../devEnv'
import { pickerEditorMap } from '../pty/registry'
import { appIconPath } from '../platform'

export function createSessionPickerWindow(editorWin: BrowserWindow): BrowserWindow {
  const win = new BrowserWindow({
    width: 1000,
    height: 400,
    resizable: true,
    title: 'Sessions',
    icon: appIconPath(join(__dirname, '../..')),
    backgroundColor: '#1e1e1e',
    parent: editorWin,
    modal: false,
    webPreferences: {
      preload: join(__dirname, '../preload/sessionPicker.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })

  win.setMenuBarVisibility(false)

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url)
    return { action: 'deny' }
  })

  if (is.dev && rendererDevUrl) {
    win.loadURL(rendererDevUrl + '/?window=session-picker')
  } else {
    win.loadFile(join(__dirname, '../renderer/index.html'), {
      query: { window: 'session-picker' }
    })
  }

  pickerEditorMap.set(win, editorWin)
  win.on('closed', () => pickerEditorMap.delete(win))

  return win
}

/** Close any open Session Picker windows belonging to `editorWin`. */
export function closeProjectSessionPickerWindows(editorWin: BrowserWindow): void {
  for (const [pickerWin, ownerEditor] of [...pickerEditorMap.entries()]) {
    if (ownerEditor !== editorWin) continue
    pickerEditorMap.delete(pickerWin)
    if (!pickerWin.isDestroyed()) {
      pickerWin.close()
    }
  }
}
