import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
export default defineConfig({ root: __dirname, plugins: [react()], build: { outDir: '/tmp/w/mock', emptyOutDir: true, assetsInlineLimit: 1e8, cssCodeSplit: false, rolldownOptions: { output: { codeSplitting: false } } } })
