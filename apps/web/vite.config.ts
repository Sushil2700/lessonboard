import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// Development mirrors the Caddy routes in production.
const proxy = { '/api': 'http://127.0.0.1:3001', '/sync': { target: 'ws://127.0.0.1:3002', ws: true }, '/livekit': { target: 'ws://127.0.0.1:7880', ws: true, rewrite: (path: string) => path.replace(/^\/livekit/, '') } };
export default defineConfig({ plugins: [react()], server: { port: 5173, proxy }, build: { target: 'es2022', chunkSizeWarningLimit: 1800 } });
