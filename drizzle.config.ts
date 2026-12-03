import { defineConfig } from 'drizzle-kit';
import { existsSync } from 'node:fs';
if (existsSync('.env')) process.loadEnvFile('.env');
export default defineConfig({ dialect: 'postgresql', schema: './apps/api/src/schema.ts', out: './apps/api/migrations', dbCredentials: { url: process.env.DATABASE_URL ?? '' } });
