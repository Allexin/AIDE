import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import { resolve } from 'path'
import react from '@vitejs/plugin-react'
import pkg from './package.json'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/main/index.ts'),
          fileIndexWorker: resolve(__dirname, 'src/main/filetree/fileIndexWorker.ts')
        }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          picker: resolve(__dirname, 'src/preload/picker.ts'),
          editor: resolve(__dirname, 'src/preload/editor.ts'),
          sessionPicker: resolve(__dirname, 'src/preload/sessionPicker.ts'),
          startupPicker: resolve(__dirname, 'src/preload/startupPicker.ts'),
          accountManager: resolve(__dirname, 'src/preload/accountManager.ts'),
          settings: resolve(__dirname, 'src/preload/settings.ts'),
          cliTools: resolve(__dirname, 'src/preload/cliTools.ts'),
          historyViewer: resolve(__dirname, 'src/preload/historyViewer.ts'),
          fileViewer: resolve(__dirname, 'src/preload/fileViewer.ts'),
          webView: resolve(__dirname, 'src/preload/webView.ts')
        }
      }
    }
  },
  renderer: {
    root: 'src/renderer',
    plugins: [react()],
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version)
    }
  }
})
