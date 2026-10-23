import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'path'
import { fileURLToPath } from 'url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
      // Shared enums (win conditions, stages) are the single source of truth.
      '@shared': path.resolve(__dirname, '../shared')
    },
    dedupe: ['react', 'react-dom', 'react/jsx-runtime']
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://localhost:6100',
        changeOrigin: true
      },
      '/socket.io': {
        target: 'http://localhost:6100',
        ws: true,
        changeOrigin: true
      }
    }
  }
})
