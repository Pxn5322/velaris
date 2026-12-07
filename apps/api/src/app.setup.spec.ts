import { describe, expect, it } from 'vitest';
import { assertStartupConfig } from './app.setup.js';

// A pasted connection string is the case that broke a deployment on
// 2026-12-07: the API booted and only the recovery and invitation links
// pointed nowhere.
const pastedDatabaseUrl =
  'postgresql://velaris_app:placeholder@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres?sslmode=verify-full';

describe('assertStartupConfig', () => {
  it('accepts an https web origin', () => {
    expect(() =>
      assertStartupConfig({
        APP_BASE_URL: 'https://velaris-web-bice.vercel.app',
      }),
    ).not.toThrow();
  });

  it('accepts a local http origin with a trailing slash', () => {
    expect(() =>
      assertStartupConfig({ APP_BASE_URL: 'http://localhost:3001/' }),
    ).not.toThrow();
  });

  it('accepts an environment without APP_BASE_URL', () => {
    expect(() => assertStartupConfig({})).not.toThrow();
    expect(() => assertStartupConfig({ APP_BASE_URL: '   ' })).not.toThrow();
  });

  it('refuses a database URL pasted into APP_BASE_URL', () => {
    expect(() =>
      assertStartupConfig({ APP_BASE_URL: pastedDatabaseUrl }),
    ).toThrow(/APP_BASE_URL/);
  });

  it('refuses a value that is not an absolute URL', () => {
    expect(() =>
      assertStartupConfig({ APP_BASE_URL: 'velaris-web-bice.vercel.app' }),
    ).toThrow(/absolute/);
  });

  it('refuses a scheme that is not http or https', () => {
    expect(() =>
      assertStartupConfig({ APP_BASE_URL: 'ftp://files.example.com' }),
    ).toThrow(/http/);
  });

  it('never repeats the refused value, which can hold a credential', () => {
    let message = '';
    try {
      assertStartupConfig({
        APP_BASE_URL:
          'postgresql://velaris_app:secret-value@example.test:5432/postgres',
      });
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain('APP_BASE_URL');
    expect(message).not.toContain('secret-value');
  });
});
