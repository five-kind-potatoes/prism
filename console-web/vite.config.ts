import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // 화면이 /api로 부르면 콘솔 API로 넘긴다
    proxy: { '/api': 'http://127.0.0.1:8001' },
  },
})
