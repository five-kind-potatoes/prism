import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5174, // 5173은 챗봇(client-app)이 쓴다
    strictPort: true,
    // nginx.conf와 같은 일을 한다: /api를 떼고 콘솔 API로 넘기고, 다른 사이트의 요청은 막는다. 모델 상태만 로그인을 확인하지 않는다
    proxy: {
      '/api/gateway/models': { target: 'http://127.0.0.1:8002', rewrite: () => '/health/models' },
      '/api': {
        target: 'http://127.0.0.1:8001',
        rewrite: (path) => path.replace(/^\/api/, ''),
        bypass: ({ headers }) => (['same-origin', 'none', undefined].includes(headers['sec-fetch-site'] as string | undefined) ? undefined : false),
      },
    },
  },
})
